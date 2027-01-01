//! The Implementation Loop's driver: one fresh agent per phase, the app judging
//! what each one reports. The agent builds and reports (`loopOutcome`); only
//! this module marks a phase done and commits it (NFR-3). The running record
//! lives in memory alone, so an app restart ends the loop and a new Start picks
//! up from the spec's marks (NFR-5).
//!
//! The judgment is in pure functions (`phase_prompt`, `judge_outcome`,
//! `silence_expired`, `should_retry`, `step_for_stage`, `open_question`,
//! `stop_line`, `evidence_markdown`, `with_approval_line`, `summary_markdown`)
//! so they test without an agent. A crashed or silent agent gets one fresh
//! retry; every other failure stops at once through `stop_loop`, the one place
//! a stop goes, with its evidence on the page.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent_manager::{AgentManager, AgentState};
use crate::agents::{Agent, PermissionMode};
use crate::board_files;
use crate::console_supervisor::find_console_dir;
use crate::hosts::{self, HostEntry};
use crate::loop_checks::{self, CheckWait, ExitKind, GreenRun, ResumeWait, StepResult};
use crate::loop_commit;
use crate::loop_line::{self, LoopTask};
use crate::loop_notify::{self, NotifyKind};
use crate::loop_report::{self, ChecksResult, EntryResult, LoopReport, ReportEntry};
use crate::loop_shared::notify as notify_call;
use crate::loop_shared::report_list::{load_reports, save_report};
use crate::loop_shared::retry::{next_strength_word, should_retry};
use crate::loop_shared::session::{read_session_state, start_session, Ctx};
use crate::loop_shared::watch::{
    silence_expired, watch_loop, WatchStep, ACTIVITY_EVERY, WATCH_EVERY,
};
use crate::loop_tools;
use crate::models::{self, StrengthRow};
use crate::phase_rounds;
use crate::round_boundary::{self, Boundary};
use crate::round_logic::Role;
use crate::session_reader::{self, ReadError};

// ---------------------------------------------------------------- the setup

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FixMode {
    #[default]
    Levels,
    Smart,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FixLevel {
    Critical,
    Warning,
    Suggestion,
}

impl FixLevel {
    pub fn word(self) -> &'static str {
        match self {
            FixLevel::Critical => "critical",
            FixLevel::Warning => "warning",
            FixLevel::Suggestion => "suggestion",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OnQuestion {
    Pause,
    Stop,
    #[default]
    Guess,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AfterLast {
    #[default]
    OfferFinalize,
    RunFinalize,
}

/// A phase's strength word: what the person picked for one phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Strength {
    Thrifty,
    Balanced,
    Best,
}

impl Strength {
    /// The word the setup, the env var and the console use.
    pub fn word(self) -> &'static str {
        match self {
            Strength::Thrifty => "thrifty",
            Strength::Balanced => "balanced",
            Strength::Best => "best",
        }
    }

    /// The word for the report and the page.
    pub fn label(self) -> &'static str {
        match self {
            Strength::Thrifty => "Thrifty",
            Strength::Balanced => "Balanced",
            Strength::Best => "Best",
        }
    }

    pub fn from_word(word: &str) -> Option<Strength> {
        match word {
            "thrifty" => Some(Strength::Thrifty),
            "balanced" => Some(Strength::Balanced),
            "best" => Some(Strength::Best),
            _ => None,
        }
    }
}

/// The env var a strength phase's agent gets; the console reads it so the
/// phase's helpers follow the phase.
pub const STRENGTH_ENV: &str = "PLAN2CODE_LOOP_STRENGTH";

/// The env var that tells the agent's tools nobody is watching: `board.mjs`
/// refuses to change a canvas board while it is `1`. The same for every agent.
pub const UNATTENDED_ENV: &str = "PLAN2CODE_UNATTENDED";

/// One saved pick: the phase's number and name (a renamed phase drops the pick)
/// and the strength word chosen for it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhasePick {
    pub n: u32,
    pub name: String,
    pub strength: Strength,
}

/// One project's entry in `loop-setup.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LoopSetup {
    pub review: bool,
    /// Extra fresh review rounds a phase gets while its own review leaves a
    /// Critical or Warning (0 turns them off). Read through `extra_rounds()`.
    pub review_rounds: u32,
    // An entry saved before this field existed fixed by level, so it keeps
    // doing that (FixMode's own default) rather than taking the new setup's.
    #[serde(default)]
    pub fix_mode: FixMode,
    pub fix: Vec<FixLevel>,
    pub commit: bool,
    pub on_question: OnQuestion,
    pub after_last: AfterLast,
    pub quick_check: String,
    pub retry_once: bool,
    pub silence_minutes: u32,
    /// How the notification is sent, when the loop needs the person or ends.
    pub notify_kind: NotifyKind,
    /// The web address it goes to; empty for none.
    pub notify_url: String,
    /// The query parameter or JSON field that carries the message, for the
    /// kinds that let the person name it.
    pub notify_param: String,
    /// Whether a phase that passes is told to the address too (the question,
    /// stop and finish messages are always sent).
    pub notify_phases: bool,
    /// Whether each phase runs on its own strength (off: every phase runs as today).
    pub phase_strength: bool,
    /// The picks per spec folder (`specs/<name>`), only for phases not yet done.
    pub strengths: BTreeMap<String, Vec<PhasePick>>,
    /// Push and wait for checks: the app does each `Loop:` task itself after
    /// the phase's commit. Written only when on, as `checks_minutes` is only
    /// when changed, so a setup with the box off keeps the shape it had.
    #[serde(skip_serializing_if = "is_off")]
    pub push_checks: bool,
    /// How long one wait for checks may take, within `CHECKS_MINUTES`.
    #[serde(skip_serializing_if = "is_default_wait")]
    pub checks_minutes: u32,
}

impl Default for LoopSetup {
    fn default() -> Self {
        LoopSetup {
            review: true,
            review_rounds: MAX_REVIEW_ROUNDS_DEFAULT,
            fix_mode: FixMode::Smart,
            fix: vec![FixLevel::Critical, FixLevel::Warning, FixLevel::Suggestion],
            commit: true,
            on_question: OnQuestion::Guess,
            after_last: AfterLast::OfferFinalize,
            quick_check: String::new(),
            retry_once: true,
            silence_minutes: 20,
            notify_kind: NotifyKind::Query,
            notify_url: String::new(),
            notify_param: loop_notify::DEFAULT_PARAM.to_string(),
            notify_phases: false,
            phase_strength: false,
            strengths: BTreeMap::new(),
            push_checks: false,
            checks_minutes: CHECKS_MINUTES_DEFAULT,
        }
    }
}

/// The shortest and longest wait for checks a setup may ask for, in minutes.
const CHECKS_MINUTES: (u32, u32) = (5, 240);
/// The wait a setup without the field takes.
const CHECKS_MINUTES_DEFAULT: u32 = 60;

fn is_off(on: &bool) -> bool {
    !*on
}

fn is_default_wait(minutes: &u32) -> bool {
    *minutes == CHECKS_MINUTES_DEFAULT
}

/// The Review rounds per phase a setup without the field takes.
const MAX_REVIEW_ROUNDS_DEFAULT: u32 = 2;
/// The most Review rounds per phase the setup allows.
const MAX_REVIEW_ROUNDS: u32 = 6;

impl LoopSetup {
    /// The extra review rounds a phase may run: none with Review off, at most 6.
    pub fn extra_rounds(&self) -> u32 {
        if self.review {
            self.review_rounds.min(MAX_REVIEW_ROUNDS)
        } else {
            0
        }
    }

    /// The levels whose leftovers matter: every level in Smart pick.
    fn chosen_levels(&self) -> Vec<FixLevel> {
        if !self.review {
            return Vec::new();
        }
        match self.fix_mode {
            FixMode::Smart => vec![FixLevel::Critical, FixLevel::Warning, FixLevel::Suggestion],
            FixMode::Levels => self.fix.clone(),
        }
    }
}

// -------------------------------------------------------------- the outcome

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Finding {
    pub level: FixLevel,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Triage {
    pub ran: bool,
    pub skipped: Vec<Finding>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Left {
    pub critical: u32,
    pub warning: u32,
    pub suggestion: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct ReviewPart {
    pub ran: bool,
    pub recheck: bool,
    pub triage: Option<Triage>,
    pub left: Left,
    pub unfixed: Vec<Finding>,
    pub fixed: Vec<Finding>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct TasksPart {
    pub blocked: Vec<String>,
    pub assumed: Vec<String>,
    /// The `Loop:` tasks the agent left open for the app (`forLoop` on the wire).
    #[serde(rename = "forLoop")]
    pub for_loop: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct TestsPart {
    pub ran: bool,
    pub passed: bool,
    pub summary: String,
    /// Names of the tests that failed, when `passed` is false.
    pub failing: Vec<String>,
    /// Names of the failing tests the phase file's Notes say are expected to
    /// fail until a later phase (`expectedFailures` on the wire).
    #[serde(rename = "expectedFailures")]
    pub expected_failures: Vec<String>,
}

/// What a phase's skill reported (`loopOutcome`, overview API).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Outcome {
    pub phase: u32,
    pub result: String,
    pub reason: Option<String>,
    pub summary: String,
    pub tests: Option<TestsPart>,
    pub review: Option<ReviewPart>,
    pub tasks: TasksPart,
    pub conflicts: Vec<String>,
    pub decisions: Vec<String>,
    pub subject: String,
    /// What the failing phase's agent suggests the person do next (a failed
    /// report only): shown on the stop screen and at the top of its report.
    #[serde(rename = "nextStep")]
    pub next_step: Option<String>,
}

// -------------------------------------------------------------- the record

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Starting,
    Build,
    Review,
    Fixes,
    Recheck,
    WaitingOnYou,
    Checking,
    Commit,
    /// The app's own push and wait for a `Loop:` task; no agent runs.
    Checks,
}

impl Step {
    pub fn label(&self) -> &'static str {
        match self {
            Step::Starting => "Starting",
            Step::Build => "Build",
            Step::Review => "Review",
            Step::Fixes => "Fixes",
            Step::Recheck => "Re-check",
            Step::WaitingOnYou => "Waiting on you",
            Step::Checking => "Checking",
            Step::Commit => "Commit",
            Step::Checks => "Waiting for checks",
        }
    }
}

/// The step a console headline stage names; any other word is Build.
pub fn step_for_stage(stage: &str) -> Step {
    let stage = stage.to_lowercase();
    if stage.contains("re-check") || stage.contains("recheck") {
        Step::Recheck
    } else if stage.contains("fix") {
        Step::Fixes
    } else if stage.contains("review") {
        Step::Review
    } else {
        Step::Build
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhaseStatus {
    Pending,
    Running,
    Done,
    Stopped,
}

#[derive(Clone, Debug)]
pub struct PhaseRecord {
    pub n: u32,
    pub name: String,
    pub status: PhaseStatus,
    pub commit: Option<String>,
    pub subject: Option<String>,
    pub retries: u32,
    /// The strength this phase runs on now: its pick, stepped up by a retry.
    /// `None` for Match my session and for a run with the toggle off.
    pub strength: Option<Strength>,
}

/// What a host program running the loop in the library (XSI) may add to one
/// run: held only on the running record, never in the saved `LoopSetup`, and
/// off by default, so a loop the app starts behaves exactly as before. A
/// caller sets it between `prepare_with()` and `begin()`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HostOptions {
    /// One more line at the end of each phase's and each extra review round's
    /// first prompt, after one blank line. One line of at most 500 characters.
    pub prompt_line: Option<String>,
    /// A phase refused only for leftover Warnings goes on, marked (`judge_for_host`).
    pub warnings_go_on: bool,
    /// A host program in the library (XSI) drives this loop with its own
    /// `AgentManager`, so a stopped agent is never offered again for New
    /// Session (`offers_agent_again`). The app leaves it off.
    pub library_host: bool,
}

/// The longest `HostOptions::prompt_line` `begin()` takes.
pub const PROMPT_LINE_MAX: usize = 500;

#[derive(Clone, Debug)]
pub struct RunningRecord {
    /// Tells a watch thread whether the record is still its own loop's.
    pub run_id: u64,
    pub project: PathBuf,
    pub spec: String,
    pub setup: LoopSetup,
    /// The host's options for this run; the default (nothing, off) unless a
    /// caller in the library changed it before `begin()`.
    pub host: HostOptions,
    pub phases: Vec<PhaseRecord>,
    pub current: usize,
    pub step: Step,
    pub sid: Option<String>,
    /// The latest phase session seen, kept across phases so a stop that comes
    /// before the next session opens can still be told to the page.
    pub last_sid: Option<String>,
    pub started_at: Instant,
    /// The same moment as epoch milliseconds, for the strip's elapsed clock.
    pub started_at_ms: u64,
    pub phase_started_at: Instant,
    /// The last sign of work (session files, the tree), for silence.
    pub last_activity: SystemTime,
    /// When the session files and the tree were last looked at.
    pub activity_checked: Instant,
    pub retries_used: u32,
    pub stop_after_phase: bool,
    /// Set by Stop now; the watch thread ends the loop on its next look.
    pub stop_now: bool,
    /// A question holds the loop (step Waiting on you).
    pub waiting: bool,
    /// The current phase's agent generation, to tell its end from an older one's.
    pub generation: u64,
    /// The phase's report and its entry from `specs.mjs status`, kept for the
    /// evidence document.
    pub last_outcome: Option<Outcome>,
    pub last_entry: Option<Value>,
    /// Output of the call that stopped the loop (a refused commit's hook), kept
    /// for the evidence document.
    pub failure_output: Option<String>,
    /// Why the call to the web address failed while a question held the loop.
    pub notify_failure: Option<String>,
    /// Everything this build has done, across stops and resumes.
    pub report: LoopReport,
    /// Why the report could not be saved, the last time it could not.
    pub report_failure: Option<String>,
    /// Phases Start found marked done with no commit behind them and opened again.
    pub rebuilt: Vec<u32>,
    /// A Resume on a dirty tree: how many uncommitted files the resumed phase's
    /// commit will take.
    pub resumed_files: Option<usize>,
    /// The branch the loop started on (None: not known, or commit off outside
    /// a repository). A detached HEAD never starts a loop.
    pub branch: Option<String>,
    /// `HEAD` when the loop started, kept for later use (nothing shows it yet).
    pub start_head: Option<String>,
    /// Files that were already changed when the loop started: the person's own
    /// work, left out of the stop screen's list of the agent's.
    pub own_dirty: Vec<String>,
    /// How many looks in a row could not read the phase's session; reset by
    /// the next good read. While it is above zero a silence stop says why.
    pub read_failures: u32,
    /// What each strength word maps to for the loop's agent, resolved once at
    /// the start (empty with the toggle off), so no phase start rereads files.
    pub strength_rows: BTreeMap<String, StrengthRow>,
    /// The launch choice's model and effort, which a Match my session phase runs on.
    pub launch_model: Option<String>,
    pub launch_effort: Option<String>,
    /// What `git status` listed when the current phase began: changes that
    /// are not the phase's, left out of its commit. `None` when it could not
    /// be read, and the commit then stages nothing. A retry keeps the first
    /// try's baseline, so the work the crashed try left is still the phase's.
    pub phase_baseline: Option<Vec<String>>,
    /// An Implement page announced while the phase had no session yet, but
    /// not yet locked by the agent's `open --loop`: adopted on a later look
    /// once its state shows the lock (`note_page`).
    pub page_candidate: Option<String>,
    /// The banner's step while a phase's extra review rounds run ("Review round
    /// 1 of 2"); it replaces the step's own label and is cleared by `set_step`.
    pub step_text: Option<String>,
    /// The extra round session the phase is waiting on, so `note_page` can hand
    /// it the page that session announces.
    pub round_wait: Option<RoundWait>,
    /// The working tree as the phase began (a snapshot), kept only when the
    /// setup allows extra review rounds: the first round reviews the diff from it.
    pub phase_start: Option<Boundary>,
    /// The extra review rounds the current phase has run, for its report entry.
    pub phase_rounds: Vec<loop_report::RoundEntry>,
    /// The leftover Warnings the host's Warning rule let go on, per phase that
    /// passed with them, for the end detail (`LoopEnded::warnings`).
    pub warnings_left: Vec<PhaseWarnings>,
    /// The push and wait under way for the current phase's `Loop:` task.
    pub check_wait: Option<CheckWait>,
    /// The stopped wait this run picks up in place of its first phase's agent.
    pub resume_wait: Option<ResumeWait>,
    /// The person chose Start without it: Push and wait for checks is on in the
    /// saved setup and off for this run.
    pub checks_off_for_run: bool,
}

/// An extra review round session a phase is waiting on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoundWait {
    pub round: u32,
    pub role: Role,
    /// The adopted page's session id.
    pub sid: Option<String>,
    /// A page announced before it showed the agent's lock, adopted once it does.
    pub candidate: Option<String>,
}

/// What one phase runs on, for its start, the strip and the report.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PhaseRun {
    /// `None`: the phase runs on the launch choice.
    pub strength: Option<Strength>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

impl PhaseRun {
    /// "sonnet, low", "opus", or "" when no model is known.
    pub fn model_text(&self) -> String {
        match (&self.model, &self.effort) {
            (Some(m), Some(e)) => format!("{m}, {e}"),
            (Some(m), None) => m.clone(),
            _ => String::new(),
        }
    }

    /// The report's word: "Thrifty", or "Match my session".
    pub fn word_text(&self) -> &'static str {
        self.strength.map_or("Match my session", Strength::label)
    }
}

fn report_time() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M").to_string()
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0)
}

impl RunningRecord {
    pub fn new(
        project: PathBuf,
        spec: String,
        setup: LoopSetup,
        phases: Vec<PhaseRecord>,
    ) -> RunningRecord {
        let now = Instant::now();
        let report = LoopReport::new(&spec, &report_time());
        RunningRecord {
            run_id: NEXT_RUN.fetch_add(1, Ordering::SeqCst),
            project,
            spec,
            setup,
            host: HostOptions::default(),
            phases,
            current: 0,
            step: Step::Starting,
            sid: None,
            last_sid: None,
            started_at: now,
            started_at_ms: epoch_ms(),
            phase_started_at: now,
            last_activity: SystemTime::now(),
            activity_checked: now,
            retries_used: 0,
            stop_after_phase: false,
            stop_now: false,
            waiting: false,
            generation: 0,
            last_outcome: None,
            last_entry: None,
            failure_output: None,
            notify_failure: None,
            report,
            report_failure: None,
            rebuilt: Vec::new(),
            resumed_files: None,
            branch: None,
            start_head: None,
            own_dirty: Vec::new(),
            read_failures: 0,
            strength_rows: BTreeMap::new(),
            launch_model: None,
            launch_effort: None,
            phase_baseline: None,
            page_candidate: None,
            step_text: None,
            round_wait: None,
            phase_start: None,
            phase_rounds: Vec::new(),
            warnings_left: Vec::new(),
            check_wait: None,
            resume_wait: None,
            checks_off_for_run: false,
        }
    }

    /// What phase `index` runs on, or `None` with Set strength per phase off.
    /// A phase whose word the agent does not map runs on the launch choice
    /// (Start is held for such a pick, so this is only a guard).
    pub fn phase_run(&self, index: usize) -> Option<PhaseRun> {
        if !self.setup.phase_strength {
            return None;
        }
        let word = self.phases.get(index)?.strength;
        if let Some(word) = word {
            if let Some(row) = self.strength_rows.get(word.word()) {
                return Some(PhaseRun {
                    strength: Some(word),
                    model: Some(row.model.clone()),
                    effort: row.effort.clone(),
                });
            }
        }
        Some(PhaseRun {
            strength: None,
            model: self.launch_model.clone(),
            effort: self.launch_effort.clone(),
        })
    }

    /// Step phase `index` one strength up for its retry: Thrifty to Balanced,
    /// Balanced to Best, Best stays; a partly mapped agent goes to the next
    /// word it maps, or stays. A Match my session phase stays.
    pub fn step_strength_up(&mut self, index: usize) {
        let Some(phase) = self.phases.get_mut(index) else {
            return;
        };
        let Some(word) = phase.strength else { return };
        if let Some(next) = next_strength_word(&self.strength_rows, word.word())
            .and_then(|w| Strength::from_word(&w))
        {
            phase.strength = Some(next);
        }
    }
}

/// What the strip in the app's top bar shows (`loop-state` event).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopStateEvent {
    pub running: bool,
    pub spec_name: String,
    /// The current phase's number in the spec, and the run's last phase number.
    pub phase: u32,
    pub phases: u32,
    pub phase_name: String,
    /// The phase this run built just before the current one, while the next starts.
    pub previous_phase: Option<u32>,
    pub previous_committed: bool,
    /// The current phase has used its retry.
    pub phase_retried: bool,
    pub step: String,
    pub started_at_ms: u64,
    pub retries_used: u32,
    pub stop_after_phase: bool,
    /// Stop now was pressed: the agent is ending and nothing more is committed.
    pub stopping: bool,
    /// Stop after this phase can be turned on (false on the run's last phase).
    pub can_stop_after: bool,
    /// The running phase's strength word, when it has one (not Match my session).
    pub strength: Option<String>,
    /// The model and effort the phase runs on, when known.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// `"phases"` for the Implementation Loop, `"rounds"` for the Review Loop.
    pub kind: &'static str,
    /// Why an Implementation Loop ended, on its last event only (left out of
    /// the JSON otherwise): for a caller in the library such as XSI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended: Option<LoopEnded>,
    /// A Review Loop's current round and its cap (0 for the phases kind).
    pub round: u32,
    pub rounds: u32,
    /// Critical and Warning per finished round (empty for the phases kind).
    pub round_counts: Vec<RoundCount>,
    /// Stop after this round is on (a Review Loop).
    pub stop_after_round: bool,
    /// What a Review Loop runs after its rounds ("Suggestions batch" or
    /// "Final check"), empty while a round runs and for the phases kind.
    pub after_rounds: &'static str,
}

/// How an Implementation Loop ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EndKind {
    /// Every phase was built.
    Finished,
    /// A stop: its cause says why.
    Stopped,
}

/// The detail of a loop's last `loop-state` event (`LoopStateEvent::ended`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopEnded {
    pub kind: EndKind,
    /// One plain word per `StopCause` (`cause_word`); left out when finished.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause: Option<&'static str>,
    /// The phase the loop was on when it ended (its number in the spec).
    pub phase: u32,
    /// The line the end screen leads with.
    pub line: String,
    /// The leftover Warnings the host's Warning rule let go on, per phase.
    pub warnings: Vec<PhaseWarnings>,
    /// The session the end screen is written to (`post_end`'s): the window
    /// shows it, since it may be following another page by then (an extra
    /// review round's), which would leave the stop or finish card unseen.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sid: Option<String>,
}

/// The leftover Warnings one phase passed with, as their texts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PhaseWarnings {
    pub phase: u32,
    pub warnings: Vec<String>,
}

/// The plain word `LoopEnded::cause` carries for a stop's cause.
pub fn cause_word(cause: &StopCause) -> &'static str {
    match cause {
        StopCause::Crash => "crash",
        StopCause::Silence => "silence",
        StopCause::Refused(_) => "refused",
        StopCause::QuickCheck => "quick-check",
        StopCause::Commit => "commit",
        StopCause::MarkedNotCommitted(_) => "marked-not-committed",
        StopCause::UnsafeFiles(_) => "unsafe-files",
        StopCause::Question => "question",
        StopCause::StoppedByPerson => "person",
        StopCause::NoSession => "no-session",
        StopCause::WatcherFailed(_) => "watcher",
        StopCause::ChecksRed { .. } => "checks-red",
        StopCause::ChecksCanceled { .. } => "checks-canceled",
        StopCause::ChecksTimeout { .. } => "checks-timeout",
        StopCause::HostTool { .. } => "host-tool",
        StopCause::RunMissing { .. } => "run-missing",
        StopCause::RunsAmbiguous { .. } => "runs-ambiguous",
        StopCause::NoChecks { .. } => "no-checks",
        StopCause::PushRefused(_) => "push-refused",
        StopCause::NoPullRequest { .. } => "no-pull-request",
        StopCause::NoRemoteBranch { .. } => "no-remote-branch",
    }
}

/// What one finished Review Loop round found, for the banner's dots.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct RoundCount {
    pub critical: u32,
    pub warning: u32,
}

impl LoopStateEvent {
    /// The last event of a loop: the strip goes away.
    pub fn ended() -> LoopStateEvent {
        LoopStateEvent {
            running: false,
            spec_name: String::new(),
            phase: 0,
            phases: 0,
            phase_name: String::new(),
            previous_phase: None,
            previous_committed: false,
            phase_retried: false,
            step: String::new(),
            started_at_ms: 0,
            retries_used: 0,
            stop_after_phase: false,
            stopping: false,
            can_stop_after: false,
            strength: None,
            model: None,
            effort: None,
            kind: "phases",
            ended: None,
            round: 0,
            rounds: 0,
            round_counts: Vec::new(),
            stop_after_round: false,
            after_rounds: "",
        }
    }

    /// `ended()` with the detail of why the loop ended, for its last event.
    pub fn ended_with(detail: LoopEnded) -> LoopStateEvent {
        LoopStateEvent {
            ended: Some(detail),
            ..LoopStateEvent::ended()
        }
    }
}

pub fn state_event(rec: &RunningRecord) -> LoopStateEvent {
    let current = rec.phases.get(rec.current);
    let previous = rec
        .current
        .checked_sub(1)
        .and_then(|at| rec.phases.get(at))
        .filter(|p| p.status == PhaseStatus::Done);
    let run = rec.phase_run(rec.current);
    LoopStateEvent {
        running: true,
        spec_name: rec
            .spec
            .strip_prefix("specs/")
            .unwrap_or(&rec.spec)
            .to_string(),
        phase: rec.phases.get(rec.current).map_or(0, |p| p.n),
        phases: rec.phases.last().map_or(0, |p| p.n),
        phase_name: current.map_or_else(String::new, |p| p.name.clone()),
        previous_phase: previous.map(|p| p.n),
        previous_committed: previous.is_some_and(|p| p.commit.is_some()),
        phase_retried: current.is_some_and(|p| p.retries > 0),
        step: rec
            .step_text
            .clone()
            .unwrap_or_else(|| rec.step.label().to_string()),
        started_at_ms: rec.started_at_ms,
        retries_used: rec.retries_used,
        stop_after_phase: rec.stop_after_phase,
        stopping: rec.stop_now,
        can_stop_after: rec.current + 1 < rec.phases.len(),
        strength: run
            .as_ref()
            .and_then(|r| r.strength)
            .map(|w| w.word().to_string()),
        model: run.as_ref().and_then(|r| r.model.clone()),
        effort: run.as_ref().and_then(|r| r.effort.clone()),
        kind: "phases",
        ended: None,
        round: 0,
        rounds: 0,
        round_counts: Vec::new(),
        stop_after_round: false,
        after_rounds: "",
    }
}

/// The running loop's strip state, or `None` when no loop runs.
pub fn current_event(slot: &LoopSlot) -> Option<LoopStateEvent> {
    lock(slot).as_ref().map(state_event)
}

/// What Resume, Fix together with an agent and Finalize need after the running record is
/// gone. Memory only (NFR-5).
#[derive(Clone)]
pub struct LastLoop {
    pub project: PathBuf,
    pub spec: String,
    pub launch: Launch,
    /// The quick check the person last confirmed in the Start dialog.
    pub confirmed_check: String,
    /// The notification the person last confirmed there.
    pub confirmed_notify: String,
}

/// The permission mode the loop setup reports while no agent runs: the last loop's (it is what
/// `loop_start` falls back to), then the launcher's answer, then none.
pub fn idle_permission_mode(
    last_loop: Option<&LastLoop>,
    launcher: Option<PermissionMode>,
) -> Option<PermissionMode> {
    last_loop.map(|last| last.launch.3).or(launcher)
}

pub type LoopSlot = Arc<Mutex<Option<RunningRecord>>>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// The phase holds. `warnings` are things to show on the report that do
    /// not stop the loop (leftover Suggestions).
    Approve {
        warnings: Vec<String>,
    },
    Refuse(String),
}

/// A poisoned mutex is still taken: the watcher catches its own panics (see
/// `watch_with`), and a panic inside a lock poisons it, so the stop that
/// follows must still be able to clear the slot.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ---------------------------------------------------------- pure judgment

/// The first prompt of a phase's fresh agent. `phase` names the phase to build,
/// so the agent never picks one by its own rules and reports another.
pub fn phase_prompt(spec: &str, phase: u32, setup: &LoopSetup) -> String {
    let skill = if setup.review {
        "plan2code-3-implement-review"
    } else {
        "plan2code-3-implement"
    };
    let mut prompt = format!("/{skill} {spec}/overview.md --web --loop --phase {phase}");
    if setup.review {
        if setup.fix_mode == FixMode::Smart {
            prompt.push_str(" --fix smart");
        } else if !setup.fix.is_empty() {
            let levels: Vec<&str> = [FixLevel::Critical, FixLevel::Warning, FixLevel::Suggestion]
                .into_iter()
                .filter(|level| setup.fix.contains(level))
                .map(FixLevel::word)
                .collect();
            prompt.push_str(&format!(" --fix {}", levels.join(",")));
        }
    }
    if setup.on_question == OnQuestion::Guess {
        prompt.push_str(" --guess");
    }
    prompt
}

/// `prompt` with the host's extra line after one blank line, when one is set
/// (`HostOptions::prompt_line`); unchanged otherwise.
pub(crate) fn with_prompt_line(prompt: String, line: Option<&str>) -> String {
    match line {
        Some(line) if !line.is_empty() => format!("{prompt}\n\n{line}"),
        _ => prompt,
    }
}

/// Why `begin()` refuses the host's extra prompt line, or `None` when it
/// takes it: one line, at most `PROMPT_LINE_MAX` characters.
pub fn prompt_line_problem(host: &HostOptions) -> Option<String> {
    let line = host.prompt_line.as_deref()?;
    if line.contains(['\n', '\r']) {
        return Some("The extra prompt line must be one line: it holds a line break".to_string());
    }
    let length = line.chars().count();
    (length > PROMPT_LINE_MAX).then(|| {
        format!("The extra prompt line is {length} characters long; at most {PROMPT_LINE_MAX} are allowed")
    })
}

fn count(tasks: &Value, key: &str) -> u64 {
    counted(tasks, key).unwrap_or(0)
}

/// A task count the spec's status gave, or `None` when the key is missing, so a
/// missing count is never read as zero.
fn counted(tasks: &Value, key: &str) -> Option<u64> {
    tasks.get(key).and_then(Value::as_u64)
}

/// How many findings of `level` the phase left: the report's counter or the
/// length of its unfixed list, whichever is larger. An agent can miscount, so
/// neither is trusted alone.
fn leftover(review: &ReviewPart, level: FixLevel) -> u32 {
    let counter = match level {
        FixLevel::Critical => review.left.critical,
        FixLevel::Warning => review.left.warning,
        FixLevel::Suggestion => review.left.suggestion,
    };
    let listed = review.unfixed.iter().filter(|f| f.level == level).count();
    counter.max(u32::try_from(listed).unwrap_or(u32::MAX))
}

/// Why a phase says it failed, for the stop line and the notification: what the
/// agent wrote, which a person can read, else the contract's reason in words.
///
/// The reason leads and the agent's summary follows it: a failed report's
/// summary often reads like success ("12 of 12 tasks, 77 tests pass"), so on
/// its own it hides why the phase stopped.
fn failed_words(outcome: &Outcome) -> String {
    let mut words = match outcome.reason.as_deref() {
        Some("tests") => "its tests failed",
        Some("findings") => "the review left findings it had to fix",
        Some("blocked") => "a task is blocked",
        Some("conflict") => "the spec conflicts with the code",
        _ => "it reported a failure",
    }
    .to_string();
    if outcome.reason.as_deref() == Some("findings") {
        if let Some(review) = &outcome.review {
            let mut left = Vec::new();
            for (level, word) in [
                (FixLevel::Critical, "Critical"),
                (FixLevel::Warning, "Warning"),
            ] {
                let n = leftover(review, level);
                if n > 0 {
                    left.push(format!("{n} {word}"));
                }
            }
            if !left.is_empty() {
                words.push_str(&format!(" ({})", left.join(" / ")));
            }
        }
    }
    let summary = one_line(&outcome.summary);
    if summary.is_empty() {
        words
    } else if words.starts_with("it reported") {
        format!("{words}: {summary}")
    } else {
        format!("{words}. The agent said: {summary}")
    }
}

/// The report's note about Suggestions the phase left unfixed, if any. They
/// never refuse a phase, but the person should see them.
fn suggestion_warning(review: &ReviewPart) -> Option<String> {
    let n = leftover(review, FixLevel::Suggestion);
    (n > 0).then(|| {
        format!(
            "{n} Suggestion{} left unfixed",
            if n == 1 { "" } else { "s" }
        )
    })
}

/// The `loopExpect` patch: the setup's judging criteria, stamped into the
/// phase's session so the console refuses a report that misses one at post
/// time, while the agent can still fix it. `fix` is "smart" or the level
/// list; an empty list means findings are reported, not fixed.
fn expect_patch(setup: &LoopSetup) -> Value {
    json!({
        "loopExpect": {
            "review": setup.review,
            "fix": match setup.fix_mode {
                FixMode::Smart => json!("smart"),
                FixMode::Levels => json!(setup.fix.iter().map(|l| l.word()).collect::<Vec<_>>()),
            },
            "guess": setup.on_question == OnQuestion::Guess,
        }
    })
}

/// `expect_patch` for a phase whose `loop_ids` tasks are the app's to do: with
/// Push and wait for checks on and any such task, the stamp also says so and
/// names them; otherwise it is `expect_patch` itself.
fn expect_patch_with(setup: &LoopSetup, loop_ids: &[String]) -> Value {
    let mut patch = expect_patch(setup);
    if setup.push_checks && !loop_ids.is_empty() {
        patch["loopExpect"]["pushChecks"] = json!(true);
        patch["loopExpect"]["loopTasks"] = json!(loop_ids);
    }
    patch
}

/// The open `Loop:` tasks of the phase whose `specs.mjs status` row is `entry`;
/// none, and nothing read, with Push and wait for checks off.
fn open_loop_tasks(
    project: &Path,
    spec: &str,
    entry: &Value,
    setup: &LoopSetup,
) -> Result<Vec<String>, String> {
    if !setup.push_checks {
        return Ok(Vec::new());
    }
    let file = loop_commit::phase_file(project, spec, entry)?;
    let text = std::fs::read_to_string(&file)
        .map_err(|e| format!("the phase file could not be read ({e})"))?;
    loop_line::open_loop_ids(&text)
}

/// Whether to take the skill's report at its word, cross-checked against the
/// spec's own marks (`phase_status` is the phase's entry from `specs.mjs
/// status`). The quick check runs after an Approve, not here.
/// Whether every failing test the report names is also listed as expected.
fn excused_failures(tests: &TestsPart) -> bool {
    !tests.failing.is_empty()
        && tests
            .failing
            .iter()
            .all(|name| tests.expected_failures.contains(name))
}

pub fn judge_outcome(outcome: &Outcome, phase_status: &Value, setup: &LoopSetup) -> Verdict {
    judge_outcome_with(outcome, phase_status, setup, &[])
}

/// How many open tasks the app may take on itself: all of them or none. With
/// Push and wait for checks on, the report must list exactly as many tasks as
/// are open, each once and each one of `loop_ids`, with none blocked.
fn left_for_loop(outcome: &Outcome, tasks: &Value, setup: &LoopSetup, loop_ids: &[String]) -> u64 {
    let listed = &outcome.tasks.for_loop;
    let open = count(tasks, "open");
    let all_marked = listed
        .iter()
        .enumerate()
        .all(|(at, id)| loop_ids.contains(id) && !listed[..at].contains(id));
    let fits = setup.push_checks
        && count(tasks, "blocked") == 0
        && all_marked
        && u64::try_from(listed.len()).is_ok_and(|n| n == open);
    if fits {
        open
    } else {
        0
    }
}

/// `judge_outcome` for a phase whose `loop_ids` tasks carry a `Loop:` line and
/// are still open: with the box on, the phase may leave exactly those the report
/// lists in `tasks.forLoop` for the app.
pub fn judge_outcome_with(
    outcome: &Outcome,
    phase_status: &Value,
    setup: &LoopSetup,
    loop_ids: &[String],
) -> Verdict {
    let refuse = |why: String| Verdict::Refuse(why);
    if outcome.result == "failed" {
        return refuse(failed_words(outcome));
    }
    if outcome.result != "passed" {
        return refuse(format!("the report said \"{}\"", outcome.result));
    }
    // Missing data is never success: a phase the spec does not show, or shows
    // without counts, cannot be taken at the report's word.
    let n = outcome.phase;
    if phase_status.is_null() {
        return refuse(format!("the spec has no status for Phase {n}"));
    }
    let tasks = &phase_status["tasks"];
    if !tasks.is_object() {
        return refuse(format!("the spec shows no task counts for Phase {n}"));
    }
    let Some(total) = counted(tasks, "total") else {
        return refuse(format!("the spec shows no task total for Phase {n}"));
    };
    if total == 0 {
        return refuse(format!("the spec shows no tasks in Phase {n}"));
    }
    // A failed test run is a refusal even when every task is ticked. Blocked
    // tasks and listed conflicts are not: the checks below cover blocked tasks
    // through the spec's own marks, and a conflict the agent worked around is
    // reported to the person, not refused (FR-7).
    // A failure is excused only when every failing test is named and also
    // listed as expected: a bare "expected" never passes, so a real failure
    // cannot be waved through.
    let mut warnings = Vec::new();
    if let Some(tests) = &outcome.tests {
        if tests.ran && !tests.passed {
            if excused_failures(tests) {
                warnings.push(format!(
                    "{} test(s) failed as the phase's Notes expect: {}",
                    tests.failing.len(),
                    tests.failing.join(", ")
                ));
            } else {
                let summary = one_line(&tests.summary);
                return refuse(if summary.is_empty() {
                    "its tests ran and failed".to_string()
                } else {
                    format!("its tests ran and failed: {summary}")
                });
            }
        }
    }
    let blocked = count(tasks, "blocked");
    // `open` already holds pending, in-progress, blocked and unknown tasks.
    let open = count(tasks, "open");
    let for_loop = left_for_loop(outcome, tasks, setup, loop_ids);
    if blocked > 0 || open > for_loop {
        return refuse(format!(
            "the spec disagrees: {blocked} blocked, {open} still open"
        ));
    }
    let assumed = count(tasks, "assumed");
    if assumed > 0 && setup.on_question != OnQuestion::Guess {
        return refuse("assumed tasks without best guess".to_string());
    }
    let done = count(tasks, "complete") + assumed + for_loop;
    if done != total {
        return refuse(format!("the spec shows {done} of {total} tasks done"));
    }
    if setup.review {
        let review = outcome.review.clone().unwrap_or_default();
        if !review.ran {
            return refuse("review did not run".to_string());
        }
        if setup.fix_mode == FixMode::Smart {
            match &review.triage {
                Some(triage) if triage.ran => {
                    let critical = triage
                        .skipped
                        .iter()
                        .filter(|f| f.level == FixLevel::Critical)
                        .count();
                    if critical > 0 {
                        return refuse(format!("{critical} Critical skipped by the triage"));
                    }
                }
                _ => return refuse("the triage did not run".to_string()),
            }
        }
        let chosen = setup.chosen_levels();
        if !chosen.is_empty() && !review.recheck {
            return refuse("the re-check did not run".to_string());
        }
        let mut left = Vec::new();
        let critical = leftover(&review, FixLevel::Critical);
        if chosen.contains(&FixLevel::Critical) && critical > 0 {
            left.push(format!("{critical} Critical"));
        }
        let warning = leftover(&review, FixLevel::Warning);
        if chosen.contains(&FixLevel::Warning) && warning > 0 {
            left.push(format!("{warning} Warning"));
        }
        if !left.is_empty() {
            return refuse(format!("{} left after the re-check", left.join(" / ")));
        }
        warnings.extend(suggestion_warning(&review));
    }
    Verdict::Approve { warnings }
}

/// The text a leftover Warning the Warning rule let go on is shown with, one
/// per leftover: its title and file from `unfixed`, or a plain line for a
/// count the list does not name.
fn warning_texts(review: &ReviewPart) -> Vec<String> {
    let named: Vec<String> = review
        .unfixed
        .iter()
        .filter(|f| f.level == FixLevel::Warning)
        .map(|f| {
            let title = one_line(&f.title);
            let file = one_line(&f.file);
            match (title.is_empty(), file.is_empty()) {
                (false, false) => format!("Warning left: {title} ({file})"),
                (false, true) => format!("Warning left: {title}"),
                (true, false) => format!("Warning left in {file}"),
                (true, true) => "Warning left: not named in the report".to_string(),
            }
        })
        .collect();
    let unnamed = usize::try_from(leftover(review, FixLevel::Warning))
        .unwrap_or(usize::MAX)
        .saturating_sub(named.len());
    named
        .into_iter()
        .chain(std::iter::repeat_n(
            "Warning left: not named in the report".to_string(),
            unnamed,
        ))
        .collect()
}

/// `judge_outcome` with the host's Warning rule on top (`HostOptions::
/// warnings_go_on`; off, this is `judge_outcome` itself). A phase that
/// `judge_outcome` refused ONLY because of leftover Warnings is approved,
/// with one warning per leftover. That also covers a report that failed with
/// reason `findings` and nothing else wrong: tests passed (or failed only as
/// expected), no conflict, and every task done by the spec's marks. A leftover
/// Critical, failed tests and blocked, open or skipped work still refuse, with
/// `judge_outcome`'s own words. Returns the verdict and the texts of the
/// Warnings it let go on (empty when the rule did not apply).
pub fn judge_for_host(
    outcome: &Outcome,
    phase_status: &Value,
    setup: &LoopSetup,
    host: &HostOptions,
) -> (Verdict, Vec<String>) {
    judge_for_host_with(outcome, phase_status, setup, host, &[])
}

/// `judge_for_host` with the phase's open `Loop:` tasks (`judge_outcome_with`).
fn judge_for_host_with(
    outcome: &Outcome,
    phase_status: &Value,
    setup: &LoopSetup,
    host: &HostOptions,
    loop_ids: &[String],
) -> (Verdict, Vec<String>) {
    let verdict = judge_outcome_with(outcome, phase_status, setup, loop_ids);
    if !host.warnings_go_on || matches!(verdict, Verdict::Approve { .. }) {
        return (verdict, Vec::new());
    }
    let Some(review) = outcome.review.as_ref().filter(|r| r.ran) else {
        return (verdict, Vec::new());
    };
    if leftover(review, FixLevel::Critical) > 0 || leftover(review, FixLevel::Warning) == 0 {
        return (verdict, Vec::new());
    }
    let findings_only = outcome.result == "failed"
        && outcome.reason.as_deref() == Some("findings")
        && outcome.conflicts.is_empty()
        && outcome
            .tests
            .as_ref()
            .is_some_and(|t| t.passed || excused_failures(t));
    if outcome.result != "passed" && !findings_only {
        return (verdict, Vec::new());
    }
    // The same report with its Warnings gone: if that holds, the Warnings were
    // the only reason for the refusal.
    let mut cleared = outcome.clone();
    let mut left = review.clone();
    left.left.warning = 0;
    left.unfixed.retain(|f| f.level != FixLevel::Warning);
    cleared.review = Some(left);
    if findings_only {
        cleared.result = "passed".to_string();
        cleared.reason = None;
    }
    match judge_outcome_with(&cleared, phase_status, setup, loop_ids) {
        Verdict::Approve { mut warnings } => {
            let texts = warning_texts(review);
            let mut all = texts.clone();
            all.append(&mut warnings);
            (Verdict::Approve { warnings: all }, texts)
        }
        Verdict::Refuse(_) => (verdict, Vec::new()),
    }
}

/// Why a loop ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StopCause {
    Crash,
    Silence,
    Refused(String),
    QuickCheck,
    Commit,
    /// The commit failed and the mark could not be taken back: the phase file
    /// (named here) says done while its work is not committed.
    MarkedNotCommitted(String),
    /// The staged files hold something that looks like a secret or is over 5 MB
    /// (every offending path). Nothing was marked or committed.
    UnsafeFiles(Vec<String>),
    Question,
    StoppedByPerson,
    NoSession,
    /// The watcher thread panicked (the panic's text, on one line). Never
    /// retried: the loop's own code failed, not the agent.
    WatcherFailed(String),
    /// From here on, stops of the push and wait (`loop_checks`, which has their
    /// words): the phase's commit is made and its `Loop:` task is still open.
    ChecksRed {
        failed: Vec<String>,
        url: String,
    },
    ChecksCanceled {
        url: String,
    },
    ChecksTimeout {
        minutes: u32,
        url: String,
    },
    /// The host's command line tool (or git, talking to the remote) could not
    /// do its part; `message` is the first line it printed.
    HostTool {
        program: String,
        problem: HostProblem,
        message: String,
        pushed: bool,
    },
    /// The workflow was started by hand and no run of it showed up.
    RunMissing {
        page: String,
    },
    RunsAmbiguous {
        urls: Vec<String>,
    },
    /// No check to wait for: none at all, or none for the jobs in `missing`.
    /// `pr` is empty for a run started by hand.
    NoChecks {
        pr: Option<u64>,
        missing: Vec<String>,
        url: String,
    },
    PushRefused(String),
    /// `pushed` when an earlier `Loop:` task of the phase already pushed.
    NoPullRequest {
        pushed: bool,
    },
    NoRemoteBranch {
        branch: String,
    },
}

/// What was wrong with the host's tool.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostProblem {
    SignedOut,
    Missing,
    /// It kept failing for as long as it was tried again.
    Unreachable,
    /// No host entry knows the remote.
    UnknownHost,
    Unreadable,
    /// The checks it shows are for another commit than the one pushed.
    OtherCommit,
}

/// Whether the session state holds a question for the person: an item still
/// open or reopened, required, not handled by the loop and not just a notice.
pub fn open_question(state: &Value) -> bool {
    first_open_question(state).is_some()
}

/// The items `open_question` counts.
fn open_questions(state: &Value) -> impl Iterator<Item = &Value> {
    state["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            matches!(item["status"].as_str(), Some("open" | "reopened"))
                && item["required"].as_bool() != Some(false)
                && item["kind"].as_str() != Some("notice")
                && item.get("handledBy").is_none_or(Value::is_null)
        })
}

/// Whether an open question is still the person's to answer, which holds the
/// loop for as long as they take. One they have answered is not: until the
/// agent settles it the item stays open, so by `open_question` alone an agent
/// that never came back for the answer would hold the loop for good.
///
/// A send nobody has collected (`phase` is `submitted`) means the agent is out
/// of its wait, where it would have picked the send up at once. A collected
/// answer is with the agent while it works. A card left open on purpose, with
/// the agent waiting again or a reply of its own under the answer, is the
/// person's again. The page reads the same rule (`submittedInFlight()` in
/// `public/selectors.js`).
pub fn waits_on_person(state: &Value) -> bool {
    if state["phase"].as_str() == Some("submitted") {
        return false;
    }
    let working = state["agent"]["status"].as_str() == Some("working");
    open_questions(state).any(|item| !(working && answer_in_hand(item)))
}

/// Whether `item` carries a sent answer the agent has neither recorded nor
/// replied to.
fn answer_in_hand(item: &Value) -> bool {
    let sent = &item["submitted"];
    if !sent.is_object() || item["answer"].is_object() {
        return false;
    }
    // Both stamps are the console's own ISO times, which sort as text.
    let at = sent["at"].as_str().unwrap_or_default();
    !item["thread"].as_array().into_iter().flatten().any(|note| {
        note["who"].as_str() == Some("agent") && note["at"].as_str().is_none_or(|t| t >= at)
    })
}

/// The first question `open_question` would count, as its title (the
/// question's body when it has no title), or `None`.
pub fn first_open_question(state: &Value) -> Option<String> {
    open_questions(state).next().map(|item| {
        let title = item["title"].as_str().map(str::trim).unwrap_or_default();
        let text = if title.is_empty() {
            item["body"].as_str().map(str::trim).unwrap_or_default()
        } else {
            title
        };
        one_line(text)
    })
}

/// Whether an announced page can be the running phase's session: the agent
/// has locked it with `open --loop` (`loop.driving`) and it holds no report
/// yet. A page without the lock is a plain `open` (or not a loop page at all),
/// and a report already there belongs to an older run.
pub fn page_is_this_phase(state: &Value) -> bool {
    state["loop"]["driving"].as_bool().unwrap_or(false)
        && state.get("loopOutcome").is_none_or(Value::is_null)
}

/// The line the stop screen leads with. `detail` is the exit reason for a
/// crash, the minutes for silence and the whole clause for a refused commit.
pub fn stop_line(cause: &StopCause, phase: u32, detail: &str, retried: bool) -> String {
    let after = if retried { " after one retry" } else { "" };
    match cause {
        StopCause::Crash => format!("Phase {phase} stopped: the agent crashed ({detail}){after}"),
        StopCause::Silence => {
            format!("Phase {phase} stopped: the agent went silent for {detail} minutes{after}")
        }
        StopCause::NoSession => {
            format!("Phase {phase} stopped: the agent never opened the console{after}")
        }
        StopCause::Refused(why) => format!("Phase {phase} stopped: {why}"),
        StopCause::QuickCheck => format!("Phase {phase} stopped: the quick check failed"),
        StopCause::Commit => {
            let why: String = one_line(detail).chars().take(100).collect();
            let why = if why.is_empty() {
                "git gave no reason".to_string()
            } else {
                why
            };
            format!(
                "Phase {phase} was not committed: {why}. The work is uncommitted; Continue building tries the commit again"
            )
        }
        StopCause::MarkedNotCommitted(file) => {
            format!("Phase {phase} is marked done in {file} but its work is not committed")
        }
        StopCause::UnsafeFiles(files) => {
            let shown: Vec<&str> = files.iter().take(5).map(String::as_str).collect();
            let more = match files.len().saturating_sub(5) {
                0 => String::new(),
                m => format!(" and {m} more"),
            };
            format!(
                "Phase {phase} was not committed: {}{more} look like secrets or are over 5 MB. Nothing was marked or committed",
                shown.join(", ")
            )
        }
        StopCause::Question if detail.is_empty() => {
            format!("Phase {phase} stopped: it asked a question")
        }
        StopCause::Question => {
            let asked: String = one_line(detail).chars().take(100).collect();
            format!("Phase {phase} stopped: it asked a question, \"{asked}\"")
        }
        StopCause::StoppedByPerson => {
            format!("Stopped during Phase {phase}. This phase's changes stay uncommitted.")
        }
        StopCause::WatcherFailed(text) => {
            let text: String = one_line(text).chars().take(100).collect();
            format!(
                "The loop's watcher failed: {text}. Nothing more was committed; Continue building starts again"
            )
        }
        StopCause::ChecksRed { .. }
        | StopCause::ChecksCanceled { .. }
        | StopCause::ChecksTimeout { .. }
        | StopCause::HostTool { .. }
        | StopCause::RunMissing { .. }
        | StopCause::RunsAmbiguous { .. }
        | StopCause::NoChecks { .. }
        | StopCause::PushRefused(_)
        | StopCause::NoPullRequest { .. }
        | StopCause::NoRemoteBranch { .. } => loop_checks::line(cause, phase),
    }
}

// ---------------------------------------------------------- the setup file

/// The key `loop-setup.json` keeps a project under: the console's `foldKey`
/// (resolved path, lowercased on Windows and macOS).
pub fn fold_key(project: &Path) -> String {
    let mut text = project.to_string_lossy().into_owned();
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        text = rest.to_string();
    }
    if cfg!(windows) {
        text = text.replace('/', "\\");
    }
    let sep: &[char] = if cfg!(windows) { &['\\'] } else { &['/'] };
    let trimmed = text.trim_end_matches(sep);
    // A bare root ("C:\" or "/") keeps its separator.
    let mut text = if trimmed.is_empty() || trimmed.ends_with(':') {
        text
    } else {
        trimmed.to_string()
    };
    if cfg!(windows) || cfg!(target_os = "macos") {
        text = text.to_lowercase();
    }
    text
}

/// This project's saved setup. The app never takes setup values from a page
/// message: the quick check reaches it only from this file.
pub fn read_setup(project: &Path) -> Result<LoopSetup, String> {
    let home = session_reader::console_home().ok_or("no home folder found")?;
    read_setup_from(&home.join("loop-setup.json"), project)
}

fn read_setup_from(file: &Path, project: &Path) -> Result<LoopSetup, String> {
    const NONE: &str = "No loop setup saved for this project";
    let text = std::fs::read_to_string(file).map_err(|_| NONE.to_string())?;
    let store: Value = serde_json::from_str(&text).map_err(|_| NONE.to_string())?;
    if store["schema"].as_u64() != Some(1) {
        return Err(NONE.to_string());
    }
    let entry = store["projects"]
        .get(fold_key(project))
        .ok_or_else(|| NONE.to_string())?;
    let mut setup: LoopSetup = serde_json::from_value(entry.clone())
        .map_err(|e| format!("The saved loop setup could not be read: {e}"))?;
    setup.checks_minutes = setup
        .checks_minutes
        .clamp(CHECKS_MINUTES.0, CHECKS_MINUTES.1);
    Ok(setup)
}

// ------------------------------------------------------------ the facts

/// What the setup screen shows about the agent a loop would use.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopFacts {
    pub agent: Option<String>,
    pub agent_label: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub prompt_support: bool,
    pub running: bool,
}

/// Whether the agent's launch can carry a first prompt. Built-in agents take
/// one, and a custom agent's template gets it appended when no argument holds
/// `{prompt}` (`build_custom_args`); a future kind can answer false.
pub fn prompt_support(agent: &Agent) -> bool {
    match agent {
        Agent::Builtin(_) | Agent::Custom(_) => true,
    }
}

// -------------------------------------------------------- starting a loop

/// `specs/<name>`: one folder directly under `specs/`, not a link. The name may
/// hold dots (`polish-3.2`) but never start with one, which also refuses `.`
/// and `..`, matching the page's `isDeletableSpecDir`.
pub fn validate_spec(project: &Path, spec: &str) -> Result<(), String> {
    let bad = || format!("not a spec folder: {spec}");
    let name = spec.strip_prefix("specs/").ok_or_else(bad)?;
    if name.is_empty()
        || name.starts_with('.')
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(bad());
    }
    let meta = std::fs::symlink_metadata(project.join("specs").join(name)).map_err(|_| bad())?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(bad());
    }
    Ok(())
}

/// Whether a phase row from `specs.mjs status` is done in its Phase Checklist:
/// the script's own `checklist` state, so `[X]` and `[?]` count as `[x]` does.
pub fn checklist_done(phase: &Value) -> bool {
    matches!(phase["checklist"].as_str(), Some("complete" | "assumed"))
}

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);

/// Everything Start checks before the confirm: the spec, the saved setup, the
/// phases left to build and the gates (FR-5). Starts nothing.
pub fn prepare(
    project: &Path,
    spec: &str,
    mode: PermissionMode,
    prompt_ok: bool,
    resuming: bool,
) -> Result<RunningRecord, String> {
    validate_spec(project, spec)?;
    let setup = read_setup(project)?;
    let report = session_reader::console_home()
        .and_then(|home| load_reports(&home, project, spec))
        .unwrap_or_default();
    prepare_with(project, spec, setup, &report, mode, prompt_ok, resuming)
}

/// `prepare` with the saved setup and report given. Reads only: a phase marked
/// done with no commit behind it stays in the list (`rebuilt`) and is opened
/// again by `reopen_rebuilt`, after the person has confirmed.
pub fn prepare_with(
    project: &Path,
    spec: &str,
    setup: LoopSetup,
    report: &LoopReport,
    mode: PermissionMode,
    prompt_ok: bool,
    resuming: bool,
) -> Result<RunningRecord, String> {
    if !setup.notify_url.is_empty()
        && !loop_notify::valid_setup(setup.notify_kind, &setup.notify_url, &setup.notify_param)
    {
        return Err("The saved notification address is not valid".to_string());
    }
    let status = loop_tools::specs_status(project, spec)?;
    // With commit on, a "done" mark must have a commit behind it.
    let rebuilt = loop_commit::unbacked_marks(project, spec, &status, report, setup.commit);
    let phases: Vec<PhaseRecord> = status["phases"]
        .as_array()
        .map(|all| {
            all.iter()
                .filter_map(|p| {
                    let n = u32::try_from(p["number"].as_u64()?).ok()?;
                    // Done is what `specs.mjs` calls done: `[x]`, `[X]` and `[?]`.
                    // A blocked `[!]` phase stays in, so the loop stops on it
                    // with its reason rather than building past it.
                    if checklist_done(p) && !rebuilt.contains(&n) {
                        return None;
                    }
                    Some(PhaseRecord {
                        n,
                        name: p["name"].as_str().unwrap_or("").to_string(),
                        status: PhaseStatus::Pending,
                        commit: None,
                        subject: None,
                        retries: 0,
                        strength: phase_pick(&setup, spec, n, p["name"].as_str().unwrap_or("")),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if phases.is_empty() {
        return Err("Nothing left to build".to_string());
    }
    // A detached HEAD would leave every phase's commit on no branch at all.
    // Outside a repository a loop with commit off may still run.
    let branch = match loop_tools::git_branch(project) {
        Ok(None) => {
            return Err("HEAD is detached. Switch to a branch before starting the loop".to_string())
        }
        Ok(branch) => branch,
        Err(e) if setup.commit => return Err(e),
        Err(_) => None,
    };
    // The page grays Start for this; Continue building never passes there.
    if setup.commit && setup.push_checks {
        if let Some(trunk) = branch.as_deref().filter(|b| is_trunk(b)) {
            return Err(format!(
                "Push and wait for checks never pushes {trunk}: switch to a feature branch, or untick it."
            ));
        }
    }
    let own_dirty = loop_tools::git_status_porcelain(project).unwrap_or_default();
    let mut resumed_files = None;
    if setup.commit {
        loop_tools::refuse_open_merge(project)?;
        let dirty = loop_tools::git_status_porcelain(project)?;
        if !dirty.is_empty() {
            // A Resume after this app stopped the spec carries the stopped
            // phase's uncommitted work by design; a fresh Start needs a clean tree.
            if !resuming {
                return Err(format!(
                    "Commit each phase needs a clean tree: {} uncommitted changes",
                    dirty.len()
                ));
            }
            resumed_files = Some(dirty.len());
        }
    }
    if mode == PermissionMode::Checked {
        return Err(
            "The loop needs permission checks off. Start a New Session with checks off first."
                .to_string(),
        );
    }
    if !prompt_ok {
        return Err(
            "This agent cannot be started with a prompt, so it cannot run the loop.".to_string(),
        );
    }
    let mut rec = RunningRecord::new(project.to_path_buf(), spec.to_string(), setup, phases);
    rec.rebuilt = rebuilt;
    rec.resumed_files = resumed_files;
    rec.branch = branch;
    rec.start_head = loop_tools::git_head_full(project).ok();
    // On a resumed run this holds the stopped phase's work too, by design: it
    // is listed as the person's own, the known limit of a baseline.
    rec.own_dirty = own_dirty;
    if resuming {
        rec.resume_wait = wait_to_resume(&rec, &status, report);
        if rec.resume_wait.is_some() {
            // The phase is committed already: nothing in the tree goes along.
            rec.resumed_files = None;
        }
    }
    Ok(rec)
}

/// The stopped wait the first phase left goes back to `CheckWait`, when all it
/// has open is `Loop:` tasks and the remote still holds the commit it pushed.
/// Anything else, or anything that cannot be read, is `None`: the phase then
/// starts with its agent, as ever.
fn wait_to_resume(rec: &RunningRecord, status: &Value, report: &LoopReport) -> Option<ResumeWait> {
    if !rec.setup.push_checks || !rec.setup.commit {
        return None;
    }
    let phase = rec.phases.first()?.n;
    let last = report.entries.iter().rev().find(|e| e.phase == phase)?;
    let part = last.checks.clone()?;
    let pushed = part.resume.head.as_str();
    if pushed.is_empty() || rec.branch.as_deref() != Some(part.branch.as_str()) {
        return None;
    }
    let entry = status["phases"]
        .as_array()?
        .iter()
        .find(|p| p["number"].as_u64() == Some(u64::from(phase)))?
        .clone();
    let file = loop_commit::phase_file(&rec.project, &rec.spec, &entry).ok()?;
    let open = loop_line::open_loop_tasks(&std::fs::read_to_string(file).ok()?).ok()?;
    let tasks = &entry["tasks"];
    let only_loop = count(tasks, "blocked") == 0
        && u64::try_from(open.len()).is_ok_and(|n| n == count(tasks, "open"));
    let task = open.into_iter().next().filter(|t| t.id == part.task)?;
    if !only_loop {
        return None;
    }
    let project = rec.project.as_path();
    let remote = loop_tools::git_remote_head(project, &part.branch).ok()??;
    let local = loop_tools::git_head_full(project).ok()?;
    // Moved on is fine when it was with commits of this branch, on top of the
    // phase's: the person pushed their fix.
    let holds = remote == pushed
        || (loop_tools::git_is_ancestor(project, pushed, &remote)
            && loop_tools::git_is_ancestor(project, &remote, &local));
    if !holds {
        return None;
    }
    let new_work = part.went_wrong()
        && (remote != pushed
            || !loop_tools::git_unpushed(project, &part.branch)
                .ok()?
                .is_empty());
    Some(ResumeWait {
        phase,
        part,
        task,
        entry,
        local,
        remote,
        new_work,
    })
}

/// The strength the person picked for phase `n` called `name` of `spec`, only
/// with the toggle on. A renamed phase drops its pick.
fn phase_pick(setup: &LoopSetup, spec: &str, n: u32, name: &str) -> Option<Strength> {
    if !setup.phase_strength {
        return None;
    }
    setup
        .strengths
        .get(spec)?
        .iter()
        .find(|p| p.n == n && p.name == name)
        .map(|p| p.strength)
}

/// What each strength word maps to for `agent`, from the shipped and user
/// model files: read once, when the loop begins.
pub fn strength_rows_for(agent: &Agent) -> BTreeMap<String, StrengthRow> {
    let models: Vec<String> = match agent {
        Agent::Builtin(entry) => models::models_for_builtin(&entry.id),
        Agent::Custom(custom) => custom.models.clone(),
    }
    .into_iter()
    .map(|m| m.id)
    .collect();
    models::strengths_for(agent.id(), &models, agent.has_effort())
}

/// Open again the phases `prepare` found marked done with no commit behind
/// them. Writes to the spec, so Start calls it only after the confirm.
pub fn reopen_rebuilt(rec: &RunningRecord) -> Result<(), String> {
    loop_commit::reopen(&rec.project, &rec.spec, &rec.rebuilt)
}

/// Whether `branch` is the repository's trunk, where a loop's commits land
/// straight on the shared line.
pub fn is_trunk(branch: &str) -> bool {
    matches!(branch, "main" | "master")
}

/// The stop screen's list: the agent's uncommitted files, at most 200.
fn uncommitted_files(project: &Path, own_dirty: &[String]) -> Vec<String> {
    let now = loop_tools::git_status_porcelain(project).unwrap_or_default();
    let mut files = agent_work(now, own_dirty);
    files.truncate(200);
    files
}

/// Whether this loop will commit straight to `main` or `master`. A Resume never
/// skips its confirm then.
pub fn commits_to_trunk(rec: &RunningRecord) -> bool {
    rec.setup.commit && rec.branch.as_deref().is_some_and(is_trunk)
}

/// The files the agent changed: what `git status` lists now, less the files
/// that were already changed when the loop started. A file both the person and
/// the agent changed is hidden from the list, a known limit.
pub fn agent_work(now: Vec<String>, own: &[String]) -> Vec<String> {
    let before: std::collections::HashSet<&str> = own.iter().map(String::as_str).collect();
    now.into_iter()
        .filter(|file| !before.contains(file.as_str()))
        .collect()
}

// ------------------------------------------------------ the Start check

/// What the Start confirm found out about the host's tool, with Push and wait
/// for checks on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Preflight {
    pub ok: bool,
    /// The host's tool by name, as the lines say it.
    pub program: String,
    /// `owner/name`, from the remote's address.
    pub repo: String,
    pub problem: String,
    /// What to do about it; empty when there is nothing to name.
    pub fix: String,
    /// The tool's own words.
    pub message: String,
}

/// How long one call of the Start check may take.
const PREFLIGHT_LIMIT: Duration = Duration::from_secs(20);

/// The longest message of the tool's the confirm shows.
const PREFLIGHT_MESSAGE_MAX: usize = 500;

/// Signs in to the branch's host and reads it once, before anything is built.
/// `None` with Push and wait for checks off. Blocks on the network.
pub fn preflight(rec: &RunningRecord) -> Option<Preflight> {
    if !rec.setup.push_checks {
        return None;
    }
    let url = loop_tools::git_remote_url(&rec.project, "origin").unwrap_or_default();
    let entry = hosts::host_for_remote(&url);
    Some(preflight_with(rec, &url, entry.as_ref()))
}

/// `preflight` for the remote address `url` and its host entry, if any.
pub(crate) fn preflight_with(
    rec: &RunningRecord,
    url: &str,
    entry: Option<&HostEntry>,
) -> Preflight {
    let remote = hosts::remote_page(url).unwrap_or_default();
    let repo = remote
        .split_once('/')
        .map_or(remote.as_str(), |(_, path)| path)
        .to_string();
    let program = entry.map_or_else(String::new, |e| {
        Path::new(&e.program)
            .file_stem()
            .map_or_else(|| e.program.clone(), |n| n.to_string_lossy().into_owned())
    });
    let failed = |problem: String, fix: String, message: &str| Preflight {
        ok: false,
        program: program.clone(),
        repo: repo.clone(),
        problem,
        fix,
        message: message.trim().chars().take(PREFLIGHT_MESSAGE_MAX).collect(),
    };
    let Some(entry) = entry else {
        return failed(
            "The app does not know how to read checks on this remote".to_string(),
            String::new(),
            "",
        );
    };
    let branch = rec.branch.as_deref().unwrap_or_default();
    let values = [("branch", branch), ("remote", remote.as_str())];
    let call = |args: &[String]| {
        let args = hosts::fill(args, &values);
        let run = loop_tools::host_run(&rec.project, entry, &args, PREFLIGHT_LIMIT);
        (loop_checks::exit_kind(entry, &run), run.output)
    };
    let missing = |message: &str| {
        let fix = if entry.install_from.is_empty() {
            "install it".to_string()
        } else {
            format!("install it from {}", entry.install_from)
        };
        failed(format!("{program} is not installed"), fix, message)
    };
    let signed_out = |message: &str| {
        failed(
            format!("{program} is signed out"),
            entry.sign_in_step(),
            message,
        )
    };
    match call(&entry.sign_in) {
        (ExitKind::Ok, _) => {}
        (ExitKind::Missing, message) => return missing(&message),
        (_, message) => return signed_out(&message),
    }
    match call(&entry.commands.pr_lookup) {
        (ExitKind::Ok, _) => {}
        // No pull request is fine here: the wait itself decides what that means.
        (_, message) if message.contains(&entry.says.no_pull_request) => {}
        (ExitKind::Missing, message) => return missing(&message),
        (ExitKind::SignedOut, message) => return signed_out(&message),
        (_, message) => {
            return failed(
                format!("{program} could not read {repo}"),
                String::new(),
                &message,
            )
        }
    }
    Preflight {
        ok: true,
        program,
        repo,
        problem: String::new(),
        fix: String::new(),
        message: String::new(),
    }
}

/// "2", "2 and 3", "2, 3 and 5".
fn listed(numbers: &[u32]) -> String {
    let words: Vec<String> = numbers.iter().map(u32::to_string).collect();
    match words.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => words.concat(),
    }
}

/// How many `Loop:` tasks the phases left hold, and which phases. A phase file
/// that cannot be read counts none: the loop says why when it gets there.
fn loop_task_count(rec: &RunningRecord) -> (usize, Vec<u32>) {
    let status = loop_tools::specs_status(&rec.project, &rec.spec).unwrap_or_default();
    let mut count = 0;
    let mut phases = Vec::new();
    for entry in status["phases"].as_array().into_iter().flatten() {
        let Some(phase) = rec
            .phases
            .iter()
            .find(|p| entry["number"].as_u64() == Some(u64::from(p.n)))
        else {
            continue;
        };
        let found = loop_commit::phase_file(&rec.project, &rec.spec, entry)
            .ok()
            .and_then(|file| std::fs::read_to_string(file).ok())
            .and_then(|text| loop_line::open_loop_tasks(&text).ok())
            .map_or(0, |tasks| tasks.len());
        if found > 0 {
            count += found;
            phases.push(phase.n);
        }
    }
    (count, phases)
}

/// What Start says about the pushes to come, with the box on.
fn push_sentences(rec: &RunningRecord) -> Vec<String> {
    let branch = rec.branch.as_deref().unwrap_or_default();
    let (count, phases) = loop_task_count(rec);
    let found = match count {
        0 => "no such task in the phases left".to_string(),
        1 => format!("1 such task, in Phase {}", listed(&phases)),
        _ => format!(
            "{count} such tasks, in {} {}",
            if phases.len() == 1 { "Phase" } else { "Phases" },
            listed(&phases)
        ),
    };
    let mut sentences = vec![format!(
        "Tasks with a Loop: line push {branch} to origin and wait up to {} minutes for their checks ({found}).",
        rec.setup.checks_minutes
    )];
    // A remote that cannot be read says so through the sign-in check.
    // With no `Loop:` task left nothing is pushed at all.
    let earlier = if count == 0 {
        0
    } else {
        loop_tools::git_unpushed(&rec.project, branch).map_or(0, |c| c.len())
    };
    match earlier {
        0 => {}
        1 => sentences.push("Also pushes 1 earlier commit not yet on origin.".to_string()),
        n => sentences.push(format!(
            "Also pushes {n} earlier commits not yet on origin."
        )),
    }
    sentences
}

/// The Start check's result: the line for a pass, or the fix and the tool's
/// own words for a failure.
fn preflight_lines(pre: &Preflight) -> Vec<crate::ui_confirm::ConfirmLine> {
    use crate::ui_confirm::ConfirmLine;
    if pre.ok {
        return vec![ConfirmLine::text(format!(
            "{} is signed in and can read {}.",
            pre.program, pre.repo
        ))];
    }
    let problem = if pre.fix.is_empty() {
        format!("{}.", pre.problem)
    } else {
        format!("{}: {}.", pre.problem, pre.fix)
    };
    let mut lines = vec![ConfirmLine::callout(problem)];
    if !pre.message.is_empty() {
        lines.push(ConfirmLine::text(pre.message.clone()));
    }
    lines
}

/// The confirm's main button and its third one, if it has one: a failed Start
/// check offers to check again and to start without the pushes.
pub fn start_buttons(pre: Option<&Preflight>) -> (&'static str, Option<&'static str>) {
    match pre {
        Some(pre) if !pre.ok => ("Start without it", Some("Check again")),
        _ => ("Start", None),
    }
}

/// Whether a Resume must ask again because of the pushes: the Start check
/// failed, or `confirmed` (the branch the person last agreed to push) is not
/// this one.
pub fn push_needs_confirm(
    rec: &RunningRecord,
    pre: Option<&Preflight>,
    confirmed: Option<&str>,
) -> bool {
    pre.is_some_and(|p| !p.ok) || (rec.setup.push_checks && confirmed != rec.branch.as_deref())
}

/// Start without it: Push and wait for checks is off for this run only. The
/// saved setup is never written here.
pub fn start_without_checks(rec: &mut RunningRecord) {
    rec.setup.push_checks = false;
    rec.checks_off_for_run = true;
    // A stopped wait is picked up only with the box on.
    rec.resume_wait = None;
}

/// The app's own Start confirm.
pub fn confirm_text(rec: &RunningRecord) -> String {
    confirm_text_with(rec, None)
}

/// `confirm_text` with the Start check's result.
pub fn confirm_text_with(rec: &RunningRecord, pre: Option<&Preflight>) -> String {
    let name = rec.spec.strip_prefix("specs/").unwrap_or(&rec.spec);
    let n = rec.phases.len();
    let phases = if n == 1 {
        "1 phase".to_string()
    } else {
        format!("{n} phases")
    };
    let check = rec.setup.quick_check.trim();
    let mut text = if check.is_empty() {
        format!("Build {phases} of {name}? No quick check is set.")
    } else {
        format!("Build {phases} of {name}? After each phase the app runs: {check}")
    };
    if rec.setup.push_checks {
        let checked = pre.map(preflight_lines).unwrap_or_default();
        for line in push_sentences(rec)
            .into_iter()
            .chain(checked.into_iter().map(|l| l.text))
        {
            text.push(' ');
            text.push_str(&line);
        }
    }
    if !rec.rebuilt.is_empty() {
        let list: Vec<String> = rec.rebuilt.iter().map(|n| format!("Phase {n}")).collect();
        text.push_str(&format!(
            " {} is marked done but has no commit in the log, so it is built again.",
            list.join(" and ")
        ));
    }
    if let Some(files) = rec.resumed_files {
        let files = if files == 1 {
            "1 uncommitted file".to_string()
        } else {
            format!("{files} uncommitted files")
        };
        text.push_str(&format!(
            " The resumed phase's commit will take {files} already in the tree."
        ));
    }
    if commits_to_trunk(rec) {
        let branch = rec.branch.as_deref().unwrap_or_default();
        text.push_str(&format!(
            " You are on `{branch}`: every phase will commit straight to it. Start only if that is what you want."
        ));
    }
    if !rec.setup.notify_url.is_empty() {
        let when = if rec.setup.notify_phases {
            "after each phase, when the loop needs you, or when it ends"
        } else {
            "When the loop needs you or ends"
        };
        text.push_str(&format!(
            " {}, {}.",
            capitalized(when),
            loop_notify::describe(
                rec.setup.notify_kind,
                &rec.setup.notify_url,
                &rec.setup.notify_param
            )
        ));
    }
    text
}

/// The same Start confirm as lines for the shell's modal: the question, the quick check in a code
/// block, the resume notes as text, and the trunk warning as an amber callout, with no literal
/// backticks (`confirm_text` stays the plain-text form).
pub fn confirm_lines(rec: &RunningRecord) -> Vec<crate::ui_confirm::ConfirmLine> {
    confirm_lines_with(rec, None)
}

/// `confirm_lines` with the Start check's result.
pub fn confirm_lines_with(
    rec: &RunningRecord,
    pre: Option<&Preflight>,
) -> Vec<crate::ui_confirm::ConfirmLine> {
    use crate::ui_confirm::ConfirmLine;
    let name = rec.spec.strip_prefix("specs/").unwrap_or(&rec.spec);
    let n = rec.phases.len();
    let phases = if n == 1 {
        "1 phase".to_string()
    } else {
        format!("{n} phases")
    };
    let mut lines = vec![ConfirmLine::text(format!("Build {phases} of {name}?"))];
    let check = rec.setup.quick_check.trim();
    if check.is_empty() {
        lines.push(ConfirmLine::text("No quick check is set."));
    } else {
        lines.push(ConfirmLine::text(
            "After each phase the app runs this quick check:",
        ));
        lines.push(ConfirmLine::code(check));
    }
    if rec.setup.push_checks {
        lines.extend(push_sentences(rec).into_iter().map(ConfirmLine::text));
        lines.extend(pre.map(preflight_lines).unwrap_or_default());
    }
    if !rec.rebuilt.is_empty() {
        let list: Vec<String> = rec.rebuilt.iter().map(|n| format!("Phase {n}")).collect();
        lines.push(ConfirmLine::text(format!(
            "{} is marked done but has no commit in the log, so it is built again.",
            list.join(" and ")
        )));
    }
    if let Some(files) = rec.resumed_files {
        let files = if files == 1 {
            "1 uncommitted file".to_string()
        } else {
            format!("{files} uncommitted files")
        };
        lines.push(ConfirmLine::text(format!(
            "The resumed phase's commit will take {files} already in the tree."
        )));
    }
    if !rec.setup.notify_url.is_empty() {
        let when = if rec.setup.notify_phases {
            "after each phase, when the loop needs you, or when it ends"
        } else {
            "When the loop needs you or ends"
        };
        lines.push(ConfirmLine::text(format!(
            "{}, {}.",
            capitalized(when),
            loop_notify::describe(
                rec.setup.notify_kind,
                &rec.setup.notify_url,
                &rec.setup.notify_param
            )
        )));
    }
    if commits_to_trunk(rec) {
        let branch = rec.branch.as_deref().unwrap_or_default();
        lines.push(ConfirmLine::callout(format!(
            "You are on {branch}: every phase will commit straight to it. Start only if that is what you want."
        )));
    }
    lines
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars
        .next()
        .map(|c| c.to_uppercase().collect::<String>() + chars.as_str())
        .unwrap_or_default()
}

/// What the Start confirm promised about the notification, to tell a change on
/// Resume; empty when no address is set.
pub fn confirmed_notify(setup: &LoopSetup) -> String {
    if setup.notify_url.is_empty() {
        String::new()
    } else {
        format!(
            "{:?} {} {} {}",
            setup.notify_kind, setup.notify_url, setup.notify_param, setup.notify_phases
        )
    }
}

/// The app's own confirm for Send a test: the saved setup's notification, or why
/// there is nothing to test.
pub fn notify_test_confirm(setup: &LoopSetup) -> Result<String, String> {
    if setup.notify_url.is_empty() {
        return Err("Fill in the address first".to_string());
    }
    if !loop_notify::valid_setup(setup.notify_kind, &setup.notify_url, &setup.notify_param) {
        return Err("The saved notification address is not valid".to_string());
    }
    Ok(format!(
        "Send a test notification? To do that, {}.",
        loop_notify::describe(setup.notify_kind, &setup.notify_url, &setup.notify_param)
    ))
}

/// Send a test: the saved notification with a message that says what it is. Must
/// not run on an async runtime's own thread (the HTTP client blocks).
pub fn send_notify_test(setup: &LoopSetup) -> Result<(), String> {
    const MESSAGE: &str =
        "Plan2Code test: the Implementation Loop's notifications will arrive here.";
    match notify(setup, MESSAGE) {
        Some(reason) => Err(format!("The test was not sent: {reason}")),
        None => Ok(()),
    }
}

/// Where the loop is, copied out of the record so a message can be written, and
/// sent, with no lock held.
#[derive(Clone, Debug)]
pub struct Where {
    pub project: String,
    pub spec: String,
    pub n: u32,
    /// The spec's last phase number (phases already done are not in the record).
    pub of: usize,
    pub name: String,
    pub phase_time: Duration,
    pub run_time: Duration,
}

impl Where {
    pub fn of(rec: &RunningRecord, index: usize) -> Where {
        let phase = &rec.phases[index];
        Where {
            project: rec
                .project
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            spec: rec
                .spec
                .strip_prefix("specs/")
                .unwrap_or(&rec.spec)
                .to_string(),
            n: phase.n,
            of: rec.phases.last().map_or(0, |p| p.n as usize),
            name: phase.name.clone(),
            phase_time: rec.phase_started_at.elapsed(),
            run_time: rec.started_at.elapsed(),
        }
    }

    /// "plan2code / lunch", or just the spec when the folder has no name.
    fn label(&self) -> String {
        if self.project.is_empty() {
            self.spec.clone()
        } else {
            format!("{} / {}", self.project, self.spec)
        }
    }

    /// "Phase 2 of 4 (Setup screen)".
    fn phase_text(&self) -> String {
        let mut text = format!("Phase {} of {}", self.n, self.of);
        if !self.name.is_empty() {
            text.push_str(&format!(" ({})", self.name));
        }
        text
    }

    /// "Elapsed: phase 6m, run 14m."
    fn elapsed(&self) -> String {
        format!(
            "Elapsed: phase {}, run {}.",
            minutes(self.phase_time),
            minutes(self.run_time)
        )
    }
}

/// "under 1m", "6m", "1h 5m".
fn minutes(time: Duration) -> String {
    let total = time.as_secs() / 60;
    match total {
        0 => "under 1m".to_string(),
        1..=59 => format!("{total}m"),
        _ => format!("{}h {}m", total / 60, total % 60),
    }
}

/// The message for a question holding the loop, or ending it (On question: Stop).
pub fn question_message(at: &Where, ended: bool) -> String {
    let (verb, tail) = if ended {
        ("stopped on", "has a question for you to answer")
    } else {
        ("is waiting on", "has a question for you to answer")
    };
    format!(
        "Plan2Code loop {verb} {}: {} {tail}. {}",
        at.label(),
        at.phase_text(),
        at.elapsed()
    )
}

/// The message for a loop that built everything.
pub fn finished_message(at: &Where, phases: usize) -> String {
    let built = if phases == 1 {
        "1 phase".to_string()
    } else {
        format!("all {phases} phases")
    };
    format!(
        "Plan2Code loop complete on {}: {built} built. Elapsed: {}.",
        at.label(),
        minutes(at.run_time)
    )
}

/// The message for a stop, or none when the person stopped it themselves.
pub fn stop_message(cause: &StopCause, at: &Where, line: &str) -> Option<String> {
    match cause {
        StopCause::StoppedByPerson => None,
        StopCause::Question => Some(question_message(at, true)),
        _ => Some(format!(
            "Plan2Code loop stopped on {} at {}: {line} {}",
            at.label(),
            at.phase_text(),
            at.elapsed()
        )),
    }
}

/// What a phase that passed did, for its message.
pub struct PhaseDone {
    /// How many tasks the phase had, all of them done (the approval checked).
    pub tasks: Option<u64>,
    pub subject: String,
    /// The commit's short id, when one was made.
    pub commit: Option<String>,
    /// The next phase's number and name, or none after the last.
    pub next: Option<(u32, String)>,
}

/// The message for a phase that passed (Also tell me when each phase is complete).
pub fn phase_message(at: &Where, done: &PhaseDone) -> String {
    let mut text = format!(
        "Plan2Code loop on {}: {} is complete.",
        at.label(),
        at.phase_text()
    );
    let mut did = Vec::new();
    if let Some(tasks) = done.tasks {
        did.push(format!(
            "{tasks} {}",
            if tasks == 1 { "task" } else { "tasks" }
        ));
    }
    match (done.subject.trim(), done.commit.as_deref()) {
        ("", Some(commit)) => did.push(format!("committed {commit}")),
        ("", None) => {}
        (subject, Some(commit)) => did.push(format!("committed \"{subject}\" ({commit})")),
        (subject, None) => did.push(format!("\"{subject}\", not committed")),
    }
    if !did.is_empty() {
        text.push_str(&format!(" Done: {}.", did.join(", ")));
    }
    match &done.next {
        Some((n, name)) if name.is_empty() => text.push_str(&format!(" Next: Phase {n}.")),
        Some((n, name)) => text.push_str(&format!(" Next: Phase {n}, {name}.")),
        None => text.push_str(" That was the last phase."),
    }
    text.push(' ');
    text.push_str(&at.elapsed());
    text
}

/// Send the setup's notification, when it has one; the reason it failed, if it did.
fn notify(setup: &LoopSetup, message: &str) -> Option<String> {
    if setup.notify_url.is_empty() {
        return None;
    }
    notify_call(
        setup.notify_kind,
        &setup.notify_url,
        &setup.notify_param,
        message,
    )
    .err()
}

/// The clause the end of a loop says about a failed call.
fn notify_failed(reason: &str) -> String {
    format!("the notification could not be sent ({reason})")
}

/// An agent's launch choice: agent, model, effort and permission mode.
pub type Launch = (Agent, Option<String>, Option<String>, PermissionMode);

/// What the app does as the loop moves. Both run on the watch thread (or the
/// command that asked) and must not call back into the driver.
pub struct Hooks {
    /// Told on every change of phase, step, retries or running (the strip).
    pub emit: Box<dyn Fn(LoopStateEvent) + Send + Sync>,
    /// A question now holds the loop: set the app's own taskbar attention, so
    /// the dot and flash do not depend on the locked page sending one.
    pub attention: Box<dyn Fn() + Send + Sync>,
}

/// A notice that waits for the new agent's console: how long before the phase
/// counts as crashed.
const NOTICE_WAIT: Duration = Duration::from_secs(180);
/// How long a phase's commit may run: a slow pre-commit hook is allowed this
/// much, where the quick calls keep their one minute.
const COMMIT_LIMIT: Duration = Duration::from_secs(10 * 60);

/// The watcher's timing, settable so a test can run a loop in milliseconds.
/// The default is the three constants above.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// How often the watcher looks at the running phase.
    pub watch_every: Duration,
    /// How long a new phase may wait for its agent's console.
    pub notice_wait: Duration,
    /// How often silence looks at the session's files and the tree.
    pub activity_every: Duration,
    /// How long a phase's commit may run, hooks included.
    pub commit_limit: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            watch_every: WATCH_EVERY,
            notice_wait: NOTICE_WAIT,
            activity_every: ACTIVITY_EVERY,
            commit_limit: COMMIT_LIMIT,
        }
    }
}

/// Store the record and start its first phase; a watch thread follows it.
pub fn begin(
    slot: &LoopSlot,
    agent: Arc<AgentManager>,
    rec: RunningRecord,
    launch: Launch,
    hooks: Hooks,
) -> Result<(), String> {
    begin_with_limits(slot, agent, rec, launch, hooks, Limits::default())
}

/// `begin` with the watcher's timing given; a test starts a real loop with
/// millisecond limits through it.
pub fn begin_with_limits(
    slot: &LoopSlot,
    agent: Arc<AgentManager>,
    rec: RunningRecord,
    launch: Launch,
    hooks: Hooks,
    limits: Limits,
) -> Result<(), String> {
    if let Some(problem) = prompt_line_problem(&rec.host) {
        return Err(problem);
    }
    let console_dir = find_console_dir()?;
    let home = session_reader::console_home().ok_or("no home folder found")?;
    // A build that stopped earlier carries on in the same report.
    let mut rec = rec;
    if rec.setup.phase_strength {
        rec.strength_rows = strength_rows_for(&launch.0);
    }
    rec.launch_model.clone_from(&launch.1);
    rec.launch_effort.clone_from(&launch.2);
    if let Some(report) = load_reports(&home, &rec.project, &rec.spec) {
        rec.report = report;
    }
    let ctx = Ctx {
        slot: Arc::clone(slot),
        agent,
        console_dir,
        home,
        launch,
        run_id: rec.run_id,
        hooks: Arc::new(hooks),
        limits,
    };
    {
        let mut guard = lock(slot);
        if guard.is_some() {
            return Err("A loop is already running".to_string());
        }
        *guard = Some(rec);
    }
    if let Err(e) = start_first(&ctx) {
        *lock(slot) = None;
        // start_phase already told the strip "Starting": take it away again.
        (ctx.hooks.emit)(LoopStateEvent::ended());
        return Err(e);
    }
    thread::spawn(move || watch(ctx));
    Ok(())
}

/// Start the run's first phase, or, when it only waits for its checks, go
/// straight back to that wait with no agent.
fn start_first(ctx: &Ctx) -> Result<(), String> {
    let resumed = {
        let mut guard = lock(&ctx.slot);
        let rec = guard.as_mut().ok_or("the loop ended")?;
        let first = rec.phases.first().map(|p| p.n);
        match rec.resume_wait.take() {
            Some(at) if first == Some(at.phase) => {
                resume_checks(rec, at);
                true
            }
            _ => false,
        }
    };
    if !resumed {
        return start_phase(ctx, 0);
    }
    // As a phase start would, end the agent on screen (Ask or Fix together).
    ctx.agent.stop();
    emit(ctx);
    Ok(())
}

/// Put the record where the stopped wait left it.
fn resume_checks(rec: &mut RunningRecord, at: ResumeWait) {
    let now = Instant::now();
    rec.check_wait = Some(CheckWait::resume(&at, rec.setup.checks_minutes, now));
    rec.current = 0;
    rec.step = Step::Checks;
    rec.phase_started_at = now;
    // No agent opens a page for this wait: its end goes to the one that told
    // of the stop.
    rec.last_sid = at.part.resume.session;
    let passed = rec
        .report
        .passed()
        .into_iter()
        .find(|e| e.phase == at.phase)
        .map(|e| (e.commit.clone(), e.subject.clone()));
    let phase = &mut rec.phases[0];
    phase.status = PhaseStatus::Running;
    if let Some((commit, subject)) = passed {
        phase.commit = commit;
        phase.subject = Some(subject);
    }
    rec.last_entry = Some(at.entry);
}

/// A page the app took: while a loop waits for its phase's session, an
/// Implement or Implement + Review page whose `state` the agent has locked
/// with `open --loop`, and that holds no report yet, is that session
/// (`page_is_this_phase`). One without the lock is kept as a candidate the
/// watch adopts once the lock shows; one with a report is ignored.
pub fn note_page(slot: &LoopSlot, workflow: &str, sid: &str, state: &Value) {
    // An extra review round's session, while a phase waits for one.
    if workflow == "review" {
        note_round_page(slot, sid, state);
        return;
    }
    if !matches!(workflow, "implement" | "implement-review") {
        return;
    }
    if let Some(rec) = lock(slot).as_mut() {
        if rec.sid.is_some() {
            return;
        }
        if page_is_this_phase(state) {
            adopt_page(rec, sid);
        } else if state.is_object() && state.get("loopOutcome").is_none_or(Value::is_null) {
            // An unreadable page (no state) is no candidate: it must not replace a real one.
            rec.page_candidate = Some(sid.to_string());
        }
    }
}

/// Hand a Review page to the extra round a phase is waiting on: the page the
/// agent locked with `open --loop` for that round and role is its session; one
/// without the lock yet is kept as a candidate the round adopts once it shows.
fn note_round_page(slot: &LoopSlot, sid: &str, state: &Value) {
    let mut guard = lock(slot);
    let Some(rec) = guard.as_mut() else { return };
    let Some(wait) = rec.round_wait.as_mut() else {
        return;
    };
    if wait.sid.is_some() {
        return;
    }
    if crate::loop_shared::rounds::page_is_this_round(state, wait.round, wait.role) {
        wait.sid = Some(sid.to_string());
        wait.candidate = None;
        rec.last_activity = SystemTime::now();
    } else if state.is_object() && state.get("roundOutcome").is_none_or(Value::is_null) {
        wait.candidate = Some(sid.to_string());
    }
}

/// Follow `sid` as the phase's session from here.
fn adopt_page(rec: &mut RunningRecord, sid: &str) {
    rec.sid = Some(sid.to_string());
    rec.last_sid = Some(sid.to_string());
    rec.last_activity = SystemTime::now();
    rec.page_candidate = None;
}

/// The candidate `note_page` held back, adopted once its state shows the
/// agent's lock; the session to follow, or `None` while there is none yet.
fn adopt_candidate(ctx: &Ctx, candidate: Option<&str>) -> Option<String> {
    let sid = candidate?;
    let state = read_session_state(ctx, sid)?;
    if !page_is_this_phase(&state) {
        return None;
    }
    let mut guard = lock(&ctx.slot);
    let rec = guard.as_mut().filter(|r| r.run_id == ctx.run_id)?;
    if rec.sid.is_none() && rec.page_candidate.as_deref() == Some(sid) {
        adopt_page(rec, sid);
    }
    rec.sid.clone()
}

/// What `git status` lists as the phase begins, as its commit's baseline.
/// The first phase of a resumed run leaves out the stopped phase's files: that
/// work is this phase's to commit.
fn phase_baseline(project: &Path, carried: &[String]) -> Option<Vec<String>> {
    let now = loop_tools::git_status_porcelain(project).ok()?;
    Some(agent_work(now, carried))
}

/// Start a fresh agent on `prompt`: on the agent's stored launch choice when it
/// has one, else on `launch` (an agent the loop stopped has forgotten it). The
/// prompt is transient either way: a later New Session opens the dashboard, it
/// does not run the phase's (or Fix it's or Finalize's) prompt again.
pub fn start_with(agent: &AgentManager, launch: &Launch, prompt: String) -> Result<(), String> {
    if agent.launch_choice().is_some() {
        agent.start_fresh(prompt)
    } else {
        agent.forget_session();
        let (kind, model, effort, mode) = launch.clone();
        agent.start_transient(kind, model, effort, mode, prompt)
    }
}

/// Start a fresh agent on `prompt` for a session of a loop, with
/// `PLAN2CODE_UNATTENDED` set. With `strength` (the word and its row) it starts
/// on that row's model and effort with `PLAN2CODE_LOOP_STRENGTH` set too;
/// without it, on the launch choice. The stored launch choice stays what it was
/// (an agent the loop stopped gets the launch choice stored, then the session's
/// own run on top).
pub fn start_phase_with(
    agent: &AgentManager,
    launch: &Launch,
    prompt: String,
    strength: Option<(Strength, &StrengthRow)>,
) -> Result<(), String> {
    let mut env = vec![(UNATTENDED_ENV.to_string(), "1".to_string())];
    if let Some((word, _)) = strength {
        env.push((STRENGTH_ENV.to_string(), word.word().to_string()));
    }
    let on = strength.map(|(_, row)| (row.model.clone(), row.effort.clone()));
    if agent.launch_choice().is_some() {
        agent.start_phase_on(prompt, on, env)
    } else {
        agent.forget_session();
        agent.start_transient_on(launch.clone(), prompt, on, env)
    }
}

/// The prompt behind Fix together with an agent: an ordinary Implement session.
pub fn fix_prompt(spec: &str) -> String {
    format!("/plan2code-3-implement {spec}/overview.md --web")
}

/// The prompt behind Ask a question: an ordinary agent on the stopped phase
/// that builds and fixes nothing. It opens the console with `--web`, which
/// joins the session already on screen, and answers through its Ask tab.
pub fn ask_prompt(spec: &str) -> String {
    format!(
        "The Implementation Loop for {spec} stopped. Change nothing: do not start the loop, \
         do not edit files and do not run git. Read {spec}/overview.md and the report so far, \
         then open the web console with --web (it joins the session already on screen). Pass \
         neither --workflow nor --spec to that open: any workflow name makes it a hop to \
         another skill, which wipes the stopped screen. Answer the person's questions through its Ask tab until they press a button on the \
         stopped screen."
    )
}

/// Start the Ask agent: `start_with` without the forget step, so the agent's
/// `open` joins the session on screen and the stopped screen stays up. The
/// prompt is transient, as `start_with`'s is.
///
/// An agent already running here is the Ask agent from an earlier press (the
/// loop's own agent ended with the stop, and Continue building, Fix together
/// and Finalize replace the screen), so a second press is answered with it,
/// never with the "already running" refusal.
pub fn start_asking(agent: &AgentManager, launch: &Launch, prompt: String) -> Result<(), String> {
    if agent.snapshot().state == crate::agent_manager::AgentState::Running {
        return Ok(());
    }
    let (kind, model, effort, mode) = launch.clone();
    agent.start_transient(kind, model, effort, mode, prompt)
}

pub fn finalize_prompt(spec: &str) -> String {
    format!("/plan2code-4-finalize {spec}/overview.md --web")
}

pub(crate) fn emit(ctx: &Ctx) {
    let event = {
        let guard = lock(&ctx.slot);
        guard
            .as_ref()
            .filter(|r| r.run_id == ctx.run_id)
            .map(state_event)
    };
    if let Some(event) = event {
        (ctx.hooks.emit)(event);
    }
}

fn start_phase(ctx: &Ctx, index: usize) -> Result<(), String> {
    // The baseline is read before the agent starts, outside the lock; a retry
    // keeps the first try's.
    let baseline = {
        let guard = lock(&ctx.slot);
        let rec = guard.as_ref().ok_or("the loop ended")?;
        let first_try = rec.phases.get(index).is_some_and(|p| p.retries == 0);
        first_try.then(|| {
            let carried = if index == 0 && rec.resumed_files.is_some() {
                rec.own_dirty.clone()
            } else {
                Vec::new()
            };
            (rec.project.clone(), carried, rec.setup.extra_rounds() > 0)
        })
    }
    .map(|(project, carried, rounds)| {
        // The tree as the phase begins, for its extra review rounds; a phase
        // that allows none never pays for the snapshot.
        let start = rounds.then(|| round_boundary::snapshot(&project).ok());
        (phase_baseline(&project, &carried), start)
    });
    let prompt = {
        let mut guard = lock(&ctx.slot);
        let rec = guard.as_mut().ok_or("the loop ended")?;
        if let Some((baseline, start)) = baseline {
            rec.phase_baseline = baseline;
            rec.phase_start = start.flatten();
            rec.phase_rounds.clear();
        }
        rec.round_wait = None;
        rec.step_text = None;
        rec.page_candidate = None;
        rec.check_wait = None;
        rec.current = index;
        rec.phases[index].status = PhaseStatus::Running;
        rec.step = Step::Starting;
        rec.sid = None;
        rec.waiting = false;
        rec.last_outcome = None;
        rec.last_entry = None;
        rec.phase_started_at = Instant::now();
        rec.activity_checked = Instant::now();
        rec.last_activity = SystemTime::now();
        let prompt = with_prompt_line(
            phase_prompt(&rec.spec, rec.phases[index].n, &rec.setup),
            rec.host.prompt_line.as_deref(),
        );
        let on = rec.phase_run(index).and_then(|run| {
            let word = run.strength?;
            Some((word, rec.strength_rows.get(word.word())?.clone()))
        });
        (prompt, on)
    };
    let (prompt, on) = prompt;
    // Said before the agent starts: the banner is up from the moment of Start,
    // and says what is happening between phases.
    emit(ctx);
    let started = start_session(ctx, &prompt, on.as_ref().map(|(word, row)| (*word, row)))?;
    let generation = started.generation;
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.generation = generation;
    }
    emit(ctx);
    Ok(())
}

// ---------------------------------------------------------- the watch loop

fn watch(ctx: Ctx) {
    watch_with(ctx, tick);
}

/// The watcher: look every `watch_every` until `step` says the loop is over.
/// A panic in `step` ends the loop with the "watcher failed" stop, so the slot
/// is cleared, the agent ended and the page told, never a loop left running
/// with nothing watching it.
fn watch_with(ctx: Ctx, mut step: impl FnMut(&Ctx) -> bool) {
    let panicked = watch_loop(ctx.limits.watch_every, || {
        if step(&ctx) {
            WatchStep::Continue
        } else {
            WatchStep::Stop
        }
    });
    if let Some(text) = panicked {
        let text: String = one_line(&text).chars().take(200).collect();
        let cause = StopCause::WatcherFailed(text);
        let line = stop_line(&cause, 0, "", false);
        stop_loop(&ctx, cause, line, &["resume", "fix"]);
    }
}

/// What one pass over the running loop needs, copied out so no lock is held
/// while a tool runs.
struct Snapshot {
    project: PathBuf,
    spec: String,
    setup: LoopSetup,
    host: HostOptions,
    current: usize,
    phase_n: u32,
    sid: Option<String>,
    waited: Duration,
    generation: u64,
    stop_now: bool,
    phase_retries: u32,
    last_activity: SystemTime,
    activity_due: bool,
    page_candidate: Option<String>,
}

/// The running loop as one look sees it, or `None` when this loop is over.
fn take_snapshot(ctx: &Ctx) -> Option<Snapshot> {
    let guard = lock(&ctx.slot);
    match guard.as_ref() {
        Some(rec) if rec.run_id == ctx.run_id => Some(Snapshot {
            project: rec.project.clone(),
            spec: rec.spec.clone(),
            setup: rec.setup.clone(),
            host: rec.host.clone(),
            current: rec.current,
            phase_n: rec.phases[rec.current].n,
            sid: rec.sid.clone(),
            waited: rec.phase_started_at.elapsed(),
            generation: rec.generation,
            stop_now: rec.stop_now,
            phase_retries: rec.phases[rec.current].retries,
            last_activity: rec.last_activity,
            activity_due: rec.activity_checked.elapsed() >= ctx.limits.activity_every,
            page_candidate: rec.page_candidate.clone(),
        }),
        _ => None,
    }
}

/// One look at the running phase. Returns false when the loop is over.
fn tick(ctx: &Ctx) -> bool {
    let Some(snap) = take_snapshot(ctx) else {
        return false;
    };
    if snap.stop_now {
        stop_by_person(ctx, &snap);
        return false;
    }
    // The app's own wait: no agent runs, so nothing below (its page, a crash,
    // silence) applies.
    if let Some(goes_on) = checks_tick(ctx, &snap, Instant::now()) {
        return goes_on;
    }
    let adopted = || adopt_candidate(ctx, snap.page_candidate.as_deref());
    let Some(sid) = snap.sid.clone().or_else(adopted) else {
        if let Some(reason) = crashed(ctx, &snap) {
            return fail(ctx, &snap, StopCause::Crash, reason);
        }
        if snap.waited > ctx.limits.notice_wait {
            return fail(ctx, &snap, StopCause::NoSession, String::new());
        }
        return true;
    };
    let session = match session_reader::load(&ctx.home, &sid) {
        Ok(session) => session,
        // Busy is the console mid-write, or a file that stays locked: look
        // again, but an ended agent is still judged and a state that never
        // frees counts as silence, or a locked file would hang the loop. It
        // is not counted as a failed read, which names a state that cannot be
        // understood.
        Err(ReadError::Busy) => {
            if let Some(go) = crash_or_outcome(ctx, &snap, &sid) {
                return go;
            }
            if silence_expired(
                SystemTime::now(),
                snap.last_activity,
                &snap.setup,
                None,
                false,
            ) {
                let minutes = snap.setup.silence_minutes.min(60);
                return fail(ctx, &snap, StopCause::Silence, minutes.to_string());
            }
            return true;
        }
        // Any other error reads as "no outcome yet": the ended-agent check
        // runs, and a session that stays unreadable counts as silence.
        Err(_) => {
            if let Some(go) = crash_or_outcome(ctx, &snap, &sid) {
                return go;
            }
            note_read_failure(ctx, true);
            let now = SystemTime::now();
            if silence_expired(now, snap.last_activity, &snap.setup, None, false) {
                let minutes = snap.setup.silence_minutes.min(60);
                return fail(ctx, &snap, StopCause::Silence, minutes.to_string());
            }
            return true;
        }
    };
    note_read_failure(ctx, false);
    let state = &session.state;
    if state["loopOutcome"].is_object() {
        return handle_outcome(ctx, &snap, &state["loopOutcome"]);
    }
    ensure_expect(ctx, &snap, &sid, state);
    if let Some(go) = crash_or_outcome(ctx, &snap, &sid) {
        return go;
    }
    // Under best guess a question is one the agent could not guess: the phase
    // stops on it at once, the stop card naming it, rather than waiting.
    if snap.setup.on_question == OnQuestion::Guess {
        if let Some(question) = first_open_question(state) {
            let cause = StopCause::Question;
            let line = stop_line(&cause, snap.phase_n, &question, false);
            stop_loop(ctx, cause, line, &["resume", "fix"]);
            return false;
        }
    }
    if snap.setup.on_question == OnQuestion::Stop && open_question(state) {
        let cause = StopCause::Question;
        let line = stop_line(&cause, snap.phase_n, "", false);
        stop_loop(ctx, cause, line, &["resume", "fix"]);
        return false;
    }
    let asked = snap.setup.on_question == OnQuestion::Pause && waits_on_person(state);
    observe(ctx, state["headline"]["stage"].as_str(), asked);

    let quiet = state["agent"]["quietMinutes"]
        .as_u64()
        .and_then(|m| u32::try_from(m).ok());
    let mut last = snap.last_activity;
    if snap.activity_due {
        last = refresh_activity(ctx, &snap, &session.dir);
    }
    if silence_expired(SystemTime::now(), last, &snap.setup, quiet, asked) {
        let minutes = snap.setup.silence_minutes.max(quiet.unwrap_or(0)).min(60);
        return fail(ctx, &snap, StopCause::Silence, minutes.to_string());
    }
    true
}

/// The agent has ended by itself: read the session once more before calling
/// it a crash, because an agent that writes its report and exits between two
/// looks must be judged, not retried. `Some(goes_on)` when it had ended (the
/// report was handled, or the crash stop or retry ran); `None` when it has not.
fn crash_or_outcome(ctx: &Ctx, snap: &Snapshot, sid: &str) -> Option<bool> {
    let reason = crashed(ctx, snap)?;
    if let Ok(session) = session_reader::load(&ctx.home, sid) {
        if session.state["loopOutcome"].is_object() {
            return Some(handle_outcome(ctx, snap, &session.state["loopOutcome"]));
        }
    }
    Some(fail(ctx, snap, StopCause::Crash, reason))
}

/// Whether `e` is a whole `loopExpect` stamp: the three fields the console
/// enforces, each the right kind. Anything less counts as no stamp, so a
/// corrupt or partial one is replaced rather than left to fail every post.
fn valid_expect(e: &Value) -> bool {
    let fix_ok = e["fix"].as_str() == Some("smart")
        || e["fix"].as_array().is_some_and(|a| {
            a.iter()
                .all(|l| ["critical", "warning", "suggestion"].contains(&l.as_str().unwrap_or("")))
        });
    e.is_object() && e["review"].is_boolean() && e["guess"].is_boolean() && fix_ok
}

/// The current phase's open `Loop:` tasks; nothing is asked with the box off.
fn current_loop_tasks(snap: &Snapshot) -> Result<Vec<String>, String> {
    if !snap.setup.push_checks {
        return Ok(Vec::new());
    }
    let status = loop_tools::specs_status(&snap.project, &snap.spec)?;
    let entry = status["phases"]
        .as_array()
        .and_then(|all| {
            all.iter()
                .find(|p| p["number"].as_u64() == Some(u64::from(snap.phase_n)))
        })
        .ok_or("the spec has no status for this phase")?;
    open_loop_tasks(&snap.project, &snap.spec, entry, &snap.setup)
}

/// The judging criteria (`loopExpect`), posted into the session so the
/// console refuses a report that misses one at post time, while the agent can
/// still fix and repost, instead of the phase stopping on the verdict later.
/// It lands only once the agent has locked the session with `open --loop`,
/// and is reposted on every look while the stored stamp is missing or not the
/// full shape (a fresh session, an unlock that dropped it, a corrupt stamp).
/// A post that does not land only weakens this early check and is retried.
fn ensure_expect(ctx: &Ctx, snap: &Snapshot, sid: &str, state: &Value) {
    if !state["loop"]["driving"].as_bool().unwrap_or(false) || valid_expect(&state["loopExpect"]) {
        return;
    }
    // A stamp is taken once, so one that could not read the Loop tasks is not
    // posted: the next look tries again. A file that never reads is refused
    // with its reason when the report is judged.
    let Ok(loop_ids) = current_loop_tasks(snap) else {
        return;
    };
    let patch = expect_patch_with(&snap.setup, &loop_ids);
    let _ = loop_tools::console_post(&ctx.console_dir, sid, &patch);
}

/// Count (or clear) the looks that could not read the session.
fn note_read_failure(ctx: &Ctx, failed: bool) {
    let mut guard = lock(&ctx.slot);
    if let Some(rec) = guard.as_mut().filter(|r| r.run_id == ctx.run_id) {
        if failed {
            rec.read_failures += 1;
        } else if rec.read_failures > 0 {
            rec.read_failures = 0;
        }
    }
}

/// The reason the current phase's agent ended by itself, if it did.
fn crashed(ctx: &Ctx, snap: &Snapshot) -> Option<String> {
    let seen = ctx.agent.snapshot();
    match seen.state {
        AgentState::Ended { reason } if seen.generation == snap.generation => Some(reason),
        _ => None,
    }
}

/// Take the step from the page's headline, or Waiting on you while a question
/// holds the loop; the first moment of a hold sets the app's own attention.
fn observe(ctx: &Ctx, stage: Option<&str>, asked: bool) {
    let (changed, hold) = {
        let mut guard = lock(&ctx.slot);
        let Some(rec) = guard.as_mut().filter(|r| r.run_id == ctx.run_id) else {
            return;
        };
        let before = (rec.step, rec.waiting);
        let newly_waiting = asked && !rec.waiting;
        rec.waiting = asked;
        if asked {
            // A held question is not silence, and the clock starts afresh the
            // moment it is answered.
            rec.last_activity = SystemTime::now();
            rec.activity_checked = Instant::now();
            rec.step = Step::WaitingOnYou;
        } else if matches!(rec.step, Step::Checking | Step::Commit) {
            // The app's own steps: the page's headline does not name them.
        } else if let Some(stage) = stage {
            rec.step = step_for_stage(stage);
        } else if rec.step == Step::WaitingOnYou {
            rec.step = Step::Build;
        }
        let hold = newly_waiting.then(|| (rec.setup.clone(), Where::of(rec, rec.current)));
        ((rec.step, rec.waiting) != before, hold)
    };
    if let Some((setup, at)) = hold {
        (ctx.hooks.attention)();
        // On its own thread: a slow address must not delay the watch.
        let (slot, run_id) = (Arc::clone(&ctx.slot), ctx.run_id);
        thread::spawn(move || {
            if let Some(reason) = notify(&setup, &question_message(&at, false)) {
                if let Some(rec) = lock(&slot).as_mut().filter(|r| r.run_id == run_id) {
                    rec.notify_failure = Some(reason);
                }
            }
        });
    }
    if changed {
        emit(ctx);
    }
}

/// A file time is never later than now: a file dated in the future (a clock
/// that was wrong, a copied file) must not hold the last sign of work ahead of
/// the clock, or silence would never fire.
pub(crate) fn clamp_to_now(time: SystemTime) -> SystemTime {
    time.min(SystemTime::now())
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()
        .map(clamp_to_now)
}

/// The newest sign of work: the session's own files, or a file `git status`
/// lists (ignored folders never appear, so they never count).
pub(crate) fn newest_work(session_dir: &Path, project: &Path) -> Option<SystemTime> {
    let mut newest = ["state.json", "events.ndjson"]
        .iter()
        .filter_map(|name| modified(&session_dir.join(name)))
        .max();
    if let Ok(files) = loop_tools::git_status_porcelain(project) {
        let tree = files
            .iter()
            .take(2000)
            .filter_map(|file| modified(&project.join(file.trim_end_matches('/'))))
            .max();
        newest = newest.max(tree);
    }
    newest
}

fn refresh_activity(ctx: &Ctx, snap: &Snapshot, session_dir: &Path) -> SystemTime {
    let newest = newest_work(session_dir, &snap.project);
    let mut guard = lock(&ctx.slot);
    let Some(rec) = guard.as_mut().filter(|r| r.run_id == ctx.run_id) else {
        return snap.last_activity;
    };
    rec.activity_checked = Instant::now();
    if let Some(time) = newest.map(clamp_to_now) {
        if time > rec.last_activity {
            rec.last_activity = time;
        }
    }
    rec.last_activity
}

/// A crash, silence or a console that never opened: one fresh retry when the
/// setup allows it, else the loop stops. Returns whether the loop goes on.
fn fail(ctx: &Ctx, snap: &Snapshot, cause: StopCause, detail: String) -> bool {
    // Stop now was pressed since this look began: the ended agent is not a
    // crash and nothing is retried.
    if stop_requested(ctx) {
        stop_by_person(ctx, snap);
        return false;
    }
    if should_retry(&cause, &snap.setup, snap.phase_retries) {
        // The retry runs one strength up, and its entry says so.
        if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
            rec.step_strength_up(snap.current);
        }
        let why = stop_line(&cause, snap.phase_n, &detail, false);
        let name = phase_name(ctx);
        add_entry(
            ctx,
            ReportEntry {
                at: report_time(),
                phase: snap.phase_n,
                name,
                result: EntryResult::Retried,
                line: why,
                retries: 1,
                assumed: phase_assumptions(&snap.project, &snap.spec, snap.phase_n, None),
                ..ReportEntry::default()
            },
        );
        {
            let mut guard = lock(&ctx.slot);
            let Some(rec) = guard.as_mut().filter(|r| r.run_id == ctx.run_id) else {
                return false;
            };
            rec.phases[snap.current].retries += 1;
            rec.retries_used += 1;
        }
        // Stop now may have come while the entry was written: no new agent.
        if stop_requested(ctx) {
            stop_by_person(ctx, snap);
            return false;
        }
        // Nothing is undone: the skill picks up at the phase's first open task.
        return match start_phase(ctx, snap.current) {
            Ok(()) => true,
            Err(e) => {
                let why = format!("the retry could not start ({})", one_line(&e));
                let cause = StopCause::Refused(why);
                let line = stop_line(&cause, snap.phase_n, "", true);
                stop_loop(ctx, cause, line, &["resume", "fix"]);
                false
            }
        };
    }
    let line = stop_line(&cause, snap.phase_n, &detail, snap.phase_retries > 0);
    stop_loop(ctx, cause, line, &["resume", "fix"]);
    false
}

fn stop_by_person(ctx: &Ctx, snap: &Snapshot) {
    let cause = StopCause::StoppedByPerson;
    // During the push and wait the phase is committed and there is nothing to
    // fix: the wait can only be picked up again.
    let waiting = lock(&ctx.slot)
        .as_ref()
        .filter(|r| r.run_id == ctx.run_id)
        .and_then(|r| r.check_wait.as_ref())
        .map(|wait| loop_checks::stopped_line(snap.phase_n, wait));
    match waiting {
        Some(line) => stop_loop(ctx, cause, line, &["resume"]),
        None => {
            let line = stop_line(&cause, snap.phase_n, "", false);
            stop_loop(ctx, cause, line, &["resume", "fix"]);
        }
    }
}

/// Stop now came before the commit began: nothing is committed. `staged` is
/// whether the loop put files in the index, which are taken out again.
fn stop_before_mark(ctx: &Ctx, snap: &Snapshot, staged: bool) -> bool {
    if staged {
        loop_commit::unstage(&snap.project);
    }
    stop_by_person(ctx, snap);
    false
}

pub(crate) fn stop_requested(ctx: &Ctx) -> bool {
    lock(&ctx.slot)
        .as_ref()
        .is_some_and(|r| r.run_id == ctx.run_id && r.stop_now)
}

/// The extra review rounds a phase's own review calls for (FR-28): with Review
/// on, `review_rounds` above zero and a Critical or Warning left in a report
/// that otherwise could pass, fresh round sessions review the phase's diff
/// before it is judged. Returns the report to judge (the phase agent's own when
/// no round ran, else with what the rounds left in its place), or `None`
/// when the loop was stopped here and the stop is already recorded.
fn extra_rounds(ctx: &Ctx, snap: &Snapshot, outcome: Outcome) -> Option<Outcome> {
    let review = outcome.review.clone().unwrap_or_default();
    let left = leftover(&review, FixLevel::Critical) + leftover(&review, FixLevel::Warning);
    // A phase that reports failed only for its findings has no other failure:
    // its tests, tasks and conflicts are still checked by the judge afterwards.
    let findings_only = outcome.result == "failed"
        && outcome.reason.as_deref() == Some("findings")
        && outcome.conflicts.is_empty();
    let tests_hold = outcome
        .tests
        .as_ref()
        .is_none_or(|t| !t.ran || t.passed || excused_failures(t));
    if snap.setup.extra_rounds() == 0
        || !review.ran
        || left == 0
        || !(outcome.result == "passed" || findings_only)
        || !tests_hold
    {
        return Some(outcome);
    }
    let n = snap.phase_n;
    let stop_with = |cause: StopCause, line: String| {
        stop_loop(ctx, cause, line, &["resume", "fix"]);
        None
    };
    let (start, prompt_line) = {
        let guard = lock(&ctx.slot);
        let rec = guard.as_ref().filter(|r| r.run_id == ctx.run_id)?;
        (rec.phase_start.clone(), rec.host.prompt_line.clone())
    };
    let Some(start) = start else {
        keep_output(
            ctx,
            "The extra review rounds were skipped: the tree as the phase began could not be recorded.",
        );
        return Some(outcome);
    };
    let input = phase_rounds::RoundsInput {
        project: snap.project.clone(),
        phase: n,
        setup: snap.setup.clone(),
        cap: snap.setup.extra_rounds(),
        helpers: phase_rounds::helpers_for(ctx),
        start,
        unfixed: review.unfixed.clone(),
        dir: ctx
            .home
            .join("loop-phase-rounds")
            .join(format!("{}-phase-{n}", ctx.run_id)),
        prompt_line,
    };
    let end = phase_rounds::run_rounds(ctx, &input);
    match end {
        phase_rounds::RoundsEnd::Done(done) => {
            keep_rounds(ctx, &done.rounds);
            Some(phase_rounds::judged_after(outcome, &done))
        }
        phase_rounds::RoundsEnd::Person { rounds } => {
            keep_rounds(ctx, &rounds);
            stop_by_person(ctx, snap);
            None
        }
        phase_rounds::RoundsEnd::Failed { reason, rounds } => {
            keep_rounds(ctx, &rounds);
            let cause = StopCause::Refused(format!(
                "an extra review round failed ({})",
                one_line(&reason)
            ));
            let line = stop_line(&cause, n, "", false);
            stop_with(cause, line)
        }
    }
}

/// Judge a phase's report and, when it holds, record it: quick check, mark,
/// approval line, commit, stop the agent, then the next phase, a stop the
/// person asked for, or the finish. A phase that left a `Loop:` task for the
/// app is committed unmarked, and the push and wait begin (`checks_tick`).
/// Returns whether the loop goes on.
fn handle_outcome(ctx: &Ctx, snap: &Snapshot, raw: &Value) -> bool {
    let n = snap.phase_n;
    let stop = |cause: StopCause, line: String| {
        stop_loop(ctx, cause, line, &["resume", "fix"]);
        false
    };
    let refused = |why: String| {
        let cause = StopCause::Refused(why);
        let line = stop_line(&cause, n, "", false);
        stop(cause, line)
    };
    let outcome: Outcome = match serde_json::from_value(raw.clone()) {
        Ok(outcome) => outcome,
        Err(e) => return refused(format!("the phase report could not be read ({e})")),
    };
    if outcome.phase != n {
        return refused(format!("the report names Phase {}", outcome.phase));
    }
    // A phase whose own review left a Critical or a Warning gets fresh review
    // rounds before it is judged (the hook; nothing else about the phase changes).
    let Some(outcome) = extra_rounds(ctx, snap, outcome) else {
        return false;
    };
    let status = match loop_tools::specs_status(&snap.project, &snap.spec) {
        Ok(status) => status,
        Err(e) => return refused(format!("the spec could not be read ({})", one_line(&e))),
    };
    let entry = status["phases"]
        .as_array()
        .and_then(|all| {
            all.iter()
                .find(|p| p["number"].as_u64() == Some(u64::from(n)))
        })
        .cloned()
        .unwrap_or(Value::Null);
    keep_report(ctx, &outcome, &entry);
    let loop_ids = match open_loop_tasks(&snap.project, &snap.spec, &entry, &snap.setup) {
        Ok(ids) => ids,
        Err(e) => return refused(one_line(&e)),
    };
    let (verdict, let_go) =
        judge_for_host_with(&outcome, &entry, &snap.setup, &snap.host, &loop_ids);
    let warnings = match verdict {
        Verdict::Refuse(why) => return refused(why),
        Verdict::Approve { warnings } => warnings,
    };
    // Every open task is then the app's to do, after the commit.
    let waits = !loop_ids.is_empty();
    if waits && !snap.setup.commit {
        return refused("Push and wait for checks needs Commit each phase".to_string());
    }

    // Everything that can fail before a file changes comes first.
    let prepared = if snap.setup.commit {
        loop_commit::prepare(&snap.project, &snap.spec, &entry, &outcome.subject)
    } else {
        loop_commit::phase_file(&snap.project, &snap.spec, &entry).map(|phase_file| {
            loop_commit::Prepared {
                message: String::new(),
                phase_file,
            }
        })
    };
    let prepared = match prepared {
        Ok(prepared) => prepared,
        Err(e) => return refused(one_line(&e)),
    };

    set_step(ctx, Step::Checking);
    let check = snap.setup.quick_check.trim();
    if !check.is_empty() {
        let run = loop_tools::quick_check(&snap.project, check, loop_tools::CHECK_LIMIT);
        if !run.ok {
            keep_output(ctx, &run.output);
            let cause = StopCause::QuickCheck;
            let line = stop_line(&cause, n, "", false);
            return stop(cause, line);
        }
    }
    // Stop now came while the check ran: nothing is staged or marked yet.
    if stop_requested(ctx) {
        return stop_before_mark(ctx, snap, false);
    }
    // With commit on, stage and look at the list before any file is marked:
    // a secret or an oversized file stops the phase with nothing to undo.
    if snap.setup.commit {
        set_step(ctx, Step::Commit);
        let baseline = lock(&ctx.slot)
            .as_ref()
            .filter(|r| r.run_id == ctx.run_id)
            .and_then(|r| r.phase_baseline.clone());
        match loop_commit::stage_and_check(&snap.project, baseline.as_deref()) {
            Ok(()) => {}
            Err(loop_commit::StageError::Add(failure)) => {
                keep_output(ctx, &failure.output);
                let left_staged = loop_commit::unstage(&snap.project);
                let cause = StopCause::Commit;
                let detail = if failure.first_line == loop_tools::STAGED_TOO_LONG
                    || failure.first_line == loop_commit::OWN_FILES_UNKNOWN
                {
                    failure.first_line.clone()
                } else {
                    format!("git add failed: {}", failure.first_line)
                };
                let mut line = stop_line(&cause, n, &detail, false);
                if let Some(why) = left_staged {
                    line = format!(
                        "{line}. The files are still staged ({why}): run git reset before committing by hand"
                    );
                }
                return stop(cause, line);
            }
            Err(loop_commit::StageError::Problem(problem)) => {
                let mut kept = problem.files.join("\n");
                if let Some(why) = &problem.left_staged {
                    kept.push_str(&format!("\n\nThey could not be unstaged: {why}"));
                }
                keep_output(ctx, &kept);
                let cause = StopCause::UnsafeFiles(problem.files);
                let mut line = stop_line(&cause, n, "", false);
                if let Some(why) = &problem.left_staged {
                    line = format!(
                        "{line}. They are still staged ({why}): run git reset before committing by hand"
                    );
                }
                return stop(cause, line);
            }
        }
    }
    if stop_requested(ctx) {
        return stop_before_mark(ctx, snap, snap.setup.commit);
    }
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let approval = approval_line(&date, &snap.setup);
    let marked = if waits {
        loop_commit::unmarked(&prepared, &snap.project, &snap.spec)
    } else {
        loop_commit::mark(&prepared, &snap.project, &snap.spec, n, &approval)
    };
    let marked = match marked {
        Ok(marked) => marked,
        Err(failure) if failure.put_back_failed => {
            // Both files could not be put back: the spec may say done with
            // nothing committed, so say so and keep the fact like a failed undo.
            keep_output(ctx, &failure.message);
            return marked_not_committed(ctx, &prepared, n);
        }
        Err(failure) => {
            keep_output(ctx, &failure.message);
            let left_staged = if snap.setup.commit {
                loop_commit::unstage(&snap.project)
            } else {
                None
            };
            let staged_note = left_staged
                .map(|why| {
                    format!("; the files are still staged ({why}): run git reset before committing by hand")
                })
                .unwrap_or_default();
            return refused(format!(
                "the phase could not be marked done ({}){staged_note}",
                one_line(&failure.message)
            ));
        }
    };

    let mut commit = None;
    if snap.setup.commit {
        // Stop now came during the mark: take the mark back, commit nothing.
        // Once the commit below begins, it is finished (and nothing follows).
        if stop_requested(ctx) {
            return match loop_commit::undo(&prepared, &marked) {
                Ok(()) => stop_before_mark(ctx, snap, true),
                Err(why) => {
                    keep_output(ctx, &why);
                    marked_not_committed(ctx, &prepared, n)
                }
            };
        }
        // A phase started again only for its push has its work committed: that
        // commit is the one to push.
        if waits && loop_commit::nothing_to_commit(&snap.project, &prepared, &marked) {
            commit = loop_tools::git_head_short(&snap.project);
        } else {
            match loop_commit::commit(&snap.project, &prepared, &marked, ctx.limits.commit_limit) {
                Ok(head) => {
                    commit = head;
                    set_marked(ctx, None);
                }
                Err(failure) => return commit_failed(ctx, snap, &prepared, &marked, &failure),
            }
        }
    }
    ctx.agent.stop();

    let passed = ReportEntry {
        at: report_time(),
        phase: n,
        name: phase_name(ctx),
        result: EntryResult::Passed,
        commit: commit.clone(),
        retries: snap.phase_retries,
        assumed: phase_assumptions(&snap.project, &snap.spec, n, Some(&entry)),
        warnings,
        rounds: lock(&ctx.slot)
            .as_ref()
            .filter(|r| r.run_id == ctx.run_id)
            .map(|r| r.phase_rounds.clone())
            .unwrap_or_default(),
        ..ReportEntry::default()
    }
    .with_outcome(&outcome);
    add_entry(ctx, passed);
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        let phase = &mut rec.phases[snap.current];
        phase.commit = commit;
        phase.subject = Some(outcome.subject.clone());
        if !let_go.is_empty() {
            rec.warnings_left.push(PhaseWarnings {
                phase: n,
                warnings: let_go,
            });
        }
    }
    if waits {
        return begin_checks(ctx, snap, &prepared.phase_file);
    }
    phase_built(ctx, snap)
}

/// The phase is committed with its `Loop:` tasks open: start the push and wait
/// for the first of them. The watcher steps it from here (`checks_tick`).
fn begin_checks(ctx: &Ctx, snap: &Snapshot, phase_file: &Path) -> bool {
    let first = || -> Result<CheckWait, String> {
        let text = std::fs::read_to_string(phase_file)
            .map_err(|e| format!("the phase file could not be read ({e})"))?;
        let task: LoopTask = loop_line::open_loop_tasks(&text)?
            .into_iter()
            .next()
            .ok_or("the phase file has no open Loop: task any more")?;
        let branch = loop_tools::git_branch(&snap.project)?.ok_or("HEAD is detached")?;
        let sha = loop_tools::git_head_full(&snap.project)?;
        let minutes = snap.setup.checks_minutes;
        Ok(CheckWait::new(task, branch, sha, minutes, Instant::now()))
    };
    match first() {
        Ok(wait) => {
            if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
                rec.check_wait = Some(wait);
            }
            set_step(ctx, Step::Checks);
            true
        }
        Err(e) => {
            let cause = StopCause::PushRefused(one_line(&e));
            let line = stop_line(&cause, snap.phase_n, "", false);
            stop_loop(ctx, cause, line, &["resume", "fix"]);
            false
        }
    }
}

/// One look at the push and wait under way: whether the loop goes on, or `None`
/// when there is none. `now` is the clock the wait's limits are read on.
fn checks_tick(ctx: &Ctx, snap: &Snapshot, now: Instant) -> Option<bool> {
    // Copied out and put back: no lock is held while a tool runs. Stop now is
    // read with it, so no call is made once it was pressed.
    let (mut wait, stop_now) = {
        let guard = lock(&ctx.slot);
        let rec = guard.as_ref().filter(|r| r.run_id == ctx.run_id)?;
        (rec.check_wait.clone()?, rec.stop_now)
    };
    if stop_now {
        stop_by_person(ctx, snap);
        return Some(false);
    }
    let result = wait.step(now, &loop_checks::ProjectIo(&snap.project));
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.check_wait = Some(wait.clone());
    }
    match result {
        StepResult::Waiting => Some(true),
        StepResult::Green(green) => Some(checks_green(ctx, snap, &wait, &green, now)),
        // Stop now came during the call: the next look ends the loop as asked.
        StepResult::Stopped(..) if stop_requested(ctx) => Some(true),
        StepResult::Stopped(cause, output) => {
            keep_output(ctx, &output);
            let line = stop_line(&cause, snap.phase_n, "", false);
            stop_loop(ctx, cause, line, &["resume", "fix"]);
            Some(false)
        }
    }
}

/// The checks went green: note it, tick the task, then wait for the phase's
/// next `Loop:` task or, with none left, mark the phase done and go on.
fn checks_green(
    ctx: &Ctx,
    snap: &Snapshot,
    wait: &CheckWait,
    green: &GreenRun,
    now: Instant,
) -> bool {
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let note = loop_checks::notes_line(
        &date,
        &green.run_url,
        &green.source,
        &wait.branch,
        wait.sha.get(..7).unwrap_or(&wait.sha),
        &green.counted,
        &wait.task.jobs,
        &green.seen,
    );
    let entry = lock(&ctx.slot)
        .as_ref()
        .filter(|r| r.run_id == ctx.run_id)
        .and_then(|r| r.last_entry.clone())
        .unwrap_or(Value::Null);
    // Hours can pass in a wait: another branch checked out by now is not this
    // phase's, and nothing is written there.
    let on_branch = match loop_tools::git_branch(&snap.project) {
        Ok(Some(now)) if now == wait.branch => Ok(()),
        Ok(Some(now)) => Err(format!("the project is on {now} now, not {}", wait.branch)),
        Ok(None) => Err(format!("HEAD is detached now, not on {}", wait.branch)),
        Err(e) => Err(e),
    };
    let file = on_branch.and_then(|()| loop_commit::phase_file(&snap.project, &snap.spec, &entry));
    let written = file.and_then(|file| {
        let at = loop_checks::GreenWrite {
            project: &snap.project,
            spec: &snap.spec,
            phase: snap.phase_n,
            phase_file: file,
            approval: &approval_line(&date, &snap.setup),
            limit: ctx.limits.commit_limit,
        };
        loop_checks::write_green(&at, &wait.task.id, &note)
    });
    let mut part = wait.part(ChecksResult::Green, Some(&green.run_url), &[]);
    let next = match written {
        Ok(loop_checks::Written::More(task)) => Some(wait.next(task, now)),
        Ok(loop_checks::Written::Done { local_commit }) => {
            part.local_commit = local_commit;
            None
        }
        Err(e) => {
            keep_output(ctx, &format!("{note}\n\n{e}"));
            let cause = StopCause::Refused(format!(
                "its checks went green, but the spec could not be updated ({})",
                one_line(&e)
            ));
            let line = stop_line(&cause, snap.phase_n, "", false);
            stop_loop(ctx, cause, line, &["resume", "fix"]);
            return false;
        }
    };
    let more = next.is_some();
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.check_wait = next;
        rec.report.note_checks(snap.phase_n, &part);
    }
    save_progress(ctx);
    more || phase_built(ctx, snap)
}

/// The current phase is built, marked and recorded: tell the person, then the
/// next phase, a stop they asked for, or the finish. Returns whether the loop
/// goes on.
fn phase_built(ctx: &Ctx, snap: &Snapshot) -> bool {
    let n = snap.phase_n;
    let (next, stop_after, stop_now, told) = {
        let mut guard = lock(&ctx.slot);
        let Some(rec) = guard.as_mut().filter(|r| r.run_id == ctx.run_id) else {
            return false;
        };
        rec.phases[snap.current].status = PhaseStatus::Done;
        let told = (rec.setup.notify_phases && !rec.setup.notify_url.is_empty()).then(|| {
            let done = PhaseDone {
                tasks: rec
                    .last_entry
                    .as_ref()
                    .and_then(|entry| counted(&entry["tasks"], "total")),
                subject: rec.phases[snap.current].subject.clone().unwrap_or_default(),
                commit: rec.phases[snap.current].commit.clone(),
                next: rec
                    .phases
                    .get(snap.current + 1)
                    .map(|p| (p.n, p.name.clone())),
            };
            (
                rec.setup.clone(),
                phase_message(&Where::of(rec, snap.current), &done),
            )
        });
        (
            (snap.current + 1 < rec.phases.len()).then_some(snap.current + 1),
            rec.stop_after_phase,
            rec.stop_now,
            told,
        )
    };
    if let Some((setup, message)) = told {
        // On its own thread: a slow address must not delay the next phase.
        let (slot, run_id) = (Arc::clone(&ctx.slot), ctx.run_id);
        thread::spawn(move || {
            if let Some(reason) = notify(&setup, &message) {
                if let Some(rec) = lock(&slot).as_mut().filter(|r| r.run_id == run_id) {
                    rec.notify_failure = Some(reason);
                }
            }
        });
    }
    // Stop now, even on the last phase: the phase is recorded as it stands,
    // and no next phase or Finalize follows.
    if stop_now {
        let how = if snap.setup.commit {
            "committed"
        } else {
            "marked done"
        };
        let can: &[&str] = if next.is_some() {
            &["resume"]
        } else {
            &["finalize"]
        };
        stop_loop(
            ctx,
            StopCause::StoppedByPerson,
            format!("Stopped after Phase {n} was {how}, as asked"),
            can,
        );
        return false;
    }
    match next {
        Some(_) if stop_after => {
            stop_loop(
                ctx,
                StopCause::StoppedByPerson,
                format!("Stopped after Phase {n}, as asked"),
                &["resume"],
            );
            false
        }
        Some(index) => match start_phase(ctx, index) {
            Ok(()) => true,
            Err(e) => {
                let cause = StopCause::Refused(format!(
                    "the next phase could not start ({})",
                    one_line(&e)
                ));
                let line = format!("The next phase could not start: {}", one_line(&e));
                stop_loop(ctx, cause, line, &["resume", "fix"]);
                false
            }
        },
        None => {
            finish(ctx);
            false
        }
    }
}

/// A commit that failed: take the mark back and stop with the work uncommitted
/// and the spec showing the phase open. When the mark cannot be taken back,
/// stop at once and save the fact, so it survives an app restart.
fn commit_failed(
    ctx: &Ctx,
    snap: &Snapshot,
    prepared: &loop_commit::Prepared,
    marked: &loop_commit::Marked,
    failure: &loop_commit::CommitFailure,
) -> bool {
    let n = snap.phase_n;
    keep_output(ctx, &failure.output);
    let (cause, line) = match loop_commit::undo(prepared, marked) {
        Ok(()) => {
            let left_staged = loop_commit::unstage(&snap.project);
            let cause = StopCause::Commit;
            let detail = match failure.stage {
                loop_commit::Stage::Add => format!("git add failed: {}", failure.first_line),
                loop_commit::Stage::Commit => failure.first_line.clone(),
            };
            let mut line = stop_line(&cause, n, &detail, false);
            if let Some(why) = left_staged {
                line = format!(
                    "{line}. The files are still staged ({why}): run git reset before committing by hand"
                );
            }
            (cause, line)
        }
        Err(why) => {
            keep_output(ctx, &format!("{why}\n\n{}", failure.output));
            return marked_not_committed(ctx, prepared, n);
        }
    };
    stop_loop(ctx, cause, line, &["resume", "fix"]);
    false
}

/// Stop at once: the phase file says done and its work is not committed. The
/// fact is saved with the report, so it survives an app restart.
fn marked_not_committed(ctx: &Ctx, prepared: &loop_commit::Prepared, n: u32) -> bool {
    let file = prepared
        .phase_file
        .file_name()
        .map_or_else(String::new, |f| f.to_string_lossy().into_owned());
    set_marked(ctx, Some((n, file.clone())));
    let cause = StopCause::MarkedNotCommitted(file);
    let line = stop_line(&cause, n, "", false);
    stop_loop(ctx, cause, line, &["resume", "fix"]);
    false
}

/// Remember (or forget) that a phase is marked done with no commit behind it.
/// `stop_loop` and `add_entry` save the report, so the fact reaches the disk.
fn set_marked(ctx: &Ctx, marked: Option<(u32, String)>) {
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        match marked {
            Some((phase, file)) => rec.report.set_marked(phase, &file),
            None => rec.report.clear_marked(),
        }
    }
}

/// The current phase's name, for a report entry.
fn phase_name(ctx: &Ctx) -> String {
    lock(&ctx.slot)
        .as_ref()
        .filter(|r| r.run_id == ctx.run_id)
        .map(|r| r.phases[r.current].name.clone())
        .unwrap_or_default()
}

/// The assumptions the phase file holds now. `entry` is the phase's row from
/// `specs.mjs status` when one is at hand; it names the file.
fn phase_assumptions(
    project: &Path,
    spec: &str,
    phase: u32,
    entry: Option<&Value>,
) -> Vec<loop_report::Assumption> {
    let file = entry
        .and_then(|e| e["file"].as_str())
        .map_or_else(|| format!("phase-{phase}.md"), str::to_string);
    std::fs::read_to_string(project.join(spec).join(file))
        .map(|text| loop_report::assumptions_in(&text))
        .unwrap_or_default()
}

/// Add to the report and save it straight away, so a crash loses nothing. A save
/// that fails never stops the loop; the report stays in memory and the end says so.
fn add_entry(ctx: &Ctx, entry: ReportEntry) {
    let mut entry = entry;
    {
        let mut guard = lock(&ctx.slot);
        let Some(rec) = guard.as_mut().filter(|r| r.run_id == ctx.run_id) else {
            return;
        };
        // What the phase ran on, with Set strength per phase on.
        if entry.strength.is_empty() {
            if let Some(run) = rec.phase_run(rec.current) {
                entry.strength = run.word_text().to_string();
                entry.model = run.model_text();
            }
        }
        rec.report.entries.push(entry);
    }
    save_progress(ctx);
}

/// Save the report as it is now.
fn save_progress(ctx: &Ctx) {
    let saved = lock(&ctx.slot)
        .as_ref()
        .filter(|r| r.run_id == ctx.run_id)
        .map(|rec| (rec.project.clone(), rec.report.clone()));
    let Some((project, report)) = saved else {
        return;
    };
    let result = save_report(&ctx.home, &project, &report);
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.report_failure = result.err();
    }
}

fn set_step(ctx: &Ctx, step: Step) {
    let changed = {
        let mut guard = lock(&ctx.slot);
        match guard.as_mut().filter(|r| r.run_id == ctx.run_id) {
            Some(rec) => {
                let changed = rec.step != step || rec.step_text.is_some();
                rec.step = step;
                rec.step_text = None;
                changed
            }
            None => false,
        }
    };
    if changed {
        emit(ctx);
    }
}

fn keep_output(ctx: &Ctx, output: &str) {
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.failure_output = Some(output.to_string());
    }
}

/// Keep the extra rounds the phase has run, for its report entry.
pub(crate) fn keep_rounds(ctx: &Ctx, rounds: &[loop_report::RoundEntry]) {
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.phase_rounds = rounds.to_vec();
    }
}

fn keep_report(ctx: &Ctx, outcome: &Outcome, entry: &Value) {
    if let Some(rec) = lock(&ctx.slot).as_mut().filter(|r| r.run_id == ctx.run_id) {
        rec.last_outcome = Some(outcome.clone());
        rec.last_entry = Some(entry.clone());
    }
}

fn one_line(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > 160 {
        let cut: String = line.chars().take(157).collect();
        format!("{cut}...")
    } else {
        line
    }
}

// ------------------------------------------------------ requests from the app

/// Stop after this phase: the phase finishes (review, mark, commit), then the
/// loop stops instead of starting the next. Returns the strip's new state.
pub fn request_stop_after(slot: &LoopSlot, on: bool) -> Result<LoopStateEvent, String> {
    let mut guard = lock(slot);
    let rec = guard.as_mut().ok_or("No loop is running")?;
    if on && rec.current + 1 >= rec.phases.len() {
        return Err("This is the last phase".to_string());
    }
    rec.stop_after_phase = on;
    Ok(state_event(rec))
}

/// Stop now: the flag is set first, so the ended agent is never taken for a
/// crash and no branch of the loop starts more work, then the agent (when one
/// is running) is ended; the watch thread tells the page. The strip's new state
/// ("Stopping") goes to `emit` while the slot is still held, so the watcher's
/// own "ended" event can never come before it; ending the agent can take a
/// while, and runs after.
pub fn request_stop_now(
    slot: &LoopSlot,
    agent: Option<&AgentManager>,
    emit: impl FnOnce(&LoopStateEvent),
) -> Result<LoopStateEvent, String> {
    let event = {
        let mut guard = lock(slot);
        let rec = guard.as_mut().ok_or("No loop is running")?;
        rec.stop_now = true;
        let event = state_event(rec);
        emit(&event);
        event
    };
    if let Some(agent) = agent {
        agent.stop();
    }
    Ok(event)
}

/// Forget the running loop without a word to the page: the app is quitting.
pub fn abandon(slot: &LoopSlot) {
    *lock(slot) = None;
}

pub fn is_running(slot: &LoopSlot) -> bool {
    lock(slot).is_some()
}

/// What the quit check says: the current phase's number, the run's last phase
/// number and the phases committed so far. `None` when no loop runs.
pub fn quit_facts(slot: &LoopSlot) -> Option<(u32, u32, Vec<u32>)> {
    lock(slot).as_ref().map(|rec| {
        let committed = rec
            .phases
            .iter()
            .filter(|p| p.status == PhaseStatus::Done && p.commit.is_some())
            .map(|p| p.n)
            .collect();
        (
            rec.phases.get(rec.current).map_or(0, |p| p.n),
            rec.phases.last().map_or(0, |p| p.n),
            committed,
        )
    })
}

// ------------------------------------------------------------ the ending

/// Every phase this build has touched, by number: what the report says for one
/// that passed, even in an earlier run before a Resume, else this run's record.
fn phase_rows(rec: &RunningRecord) -> Value {
    let passed = rec.report.passed();
    let mut rows: Vec<(u32, Value)> = passed
        .iter()
        .map(|e| {
            (
                e.phase,
                json!({
                    "n": e.phase,
                    "name": e.name,
                    "commit": e.commit,
                    "unfixed": e.skipped.len() + e.left_open.len(),
                    "retries": e.retries,
                    "fixed": e.fixed.len(),
                    "skipped": e.skipped.len(),
                    "left": e.left_open.len(),
                    "assumed": e.assumed.len(),
                    "decisions": e.decisions.len(),
                }),
            )
        })
        .collect();
    for p in &rec.phases {
        if !rows.iter().any(|(n, _)| *n == p.n) {
            rows.push((
                p.n,
                json!({
                    "n": p.n,
                    "name": p.name,
                    "commit": p.commit,
                    "unfixed": 0,
                    "retries": p.retries,
                    "fixed": 0,
                    "skipped": 0,
                    "left": 0,
                    "assumed": 0,
                    "decisions": 0,
                }),
            ));
        }
    }
    let entries = &rec.report.entries;
    for (n, row) in &mut rows {
        // A wait's result is noted on the latest pass (`note_checks`), which a
        // stop's own entry can follow.
        let passed = |e: &ReportEntry| e.phase == *n && e.result == EntryResult::Passed;
        let Some(at) = entries
            .iter()
            .rposition(passed)
            .or_else(|| entries.iter().rposition(|e| e.phase == *n))
        else {
            continue;
        };
        add_checks(row, &entries[at]);
        // A later phase's push took the commit with it.
        let pushed_since = entries[at + 1..]
            .iter()
            .any(|e| e.phase != *n && e.checks.as_ref().is_some_and(|c| !c.pushed.is_empty()));
        if let Some(row) = row.as_object_mut().filter(|_| pushed_since) {
            row.remove("localCommit");
        }
    }
    rows.sort_by_key(|(n, _)| *n);
    Value::Array(rows.into_iter().map(|(_, row)| row).collect())
}

/// What the end and stop screens say about the checks of a phase's latest
/// entry: the result with its run's address, and a commit that stayed here.
fn add_checks(row: &mut Value, entry: &ReportEntry) {
    let Some(part) = entry.checks.as_ref() else {
        return;
    };
    // The page takes only an https address of this size (patches.mjs).
    if part.run_url.starts_with("https://") && part.run_url.len() <= 500 {
        row["checks"] = json!({ "result": part.result.word(), "url": part.run_url });
    }
    if let Some(commit) = &part.local_commit {
        row["localCommit"] = json!(commit.chars().take(7).collect::<String>());
    }
}

/// The stop's evidence with the report so far under it, within the size limit.
fn evidence_with_report(evidence: &str, rec: &RunningRecord) -> String {
    let mut md = format!(
        "{evidence}\n# Everything the loop has done so far\n\n{}",
        loop_report::body_markdown(&rec.report)
    );
    if let Some(why) = &rec.report_failure {
        md.push_str(&format!(
            "\nThe report could not be saved along the way ({}), so a crash of the app would lose it.\n",
            one_line(why)
        ));
    }
    if md.len() > EVIDENCE_LIMIT {
        let mut cut = EVIDENCE_LIMIT;
        while !md.is_char_boundary(cut) {
            cut -= 1;
        }
        md.truncate(cut);
        md.push_str(
            "\n\n(cut here: the rest is kept, and is in the report when the build finishes)\n",
        );
    }
    md
}

const EVIDENCE_LIMIT: usize = 100 * 1024;
const OUTPUT_KEEP: usize = 40 * 1024;

/// The last `max` bytes of `text`, cut on a character boundary.
fn tail(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("(earlier output left out)\n{}", &text[start..])
}

pub(crate) fn fenced(text: &str) -> String {
    let body = tail(text.trim_end(), OUTPUT_KEEP).replace("```", "'''");
    format!("```\n{body}\n```\n")
}

/// Task ids from a `specs.mjs status` list (`blockedTasks`, `assumedTasks`):
/// plain ids or objects that name one.
fn task_ids(entry: &Value, key: &str) -> Vec<String> {
    entry[key]
        .as_array()
        .map(|all| {
            all.iter()
                .map(|t| match t {
                    Value::String(id) => id.clone(),
                    Value::Object(_) => t["id"]
                        .as_str()
                        .or_else(|| t["task"].as_str())
                        .map_or_else(|| t.to_string(), str::to_string),
                    other => other.to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn ids_text(ids: Vec<String>) -> String {
    if ids.is_empty() {
        "none".to_string()
    } else {
        ids.join(", ")
    }
}

fn report_section(outcome: &Outcome, entry: Option<&Value>) -> String {
    let mut md = String::from("\n## What the phase reported\n\n");
    md.push_str(&format!("- Summary: {}\n", one_line(&outcome.summary)));
    let tests = match &outcome.tests {
        Some(t) if !t.summary.is_empty() => one_line(&t.summary),
        Some(t) if t.passed => "passed".to_string(),
        Some(t) if t.ran => "failed".to_string(),
        _ => "not reported".to_string(),
    };
    md.push_str(&format!("- Tests: {tests}\n"));
    if let Some(review) = &outcome.review {
        md.push_str(&format!(
            "- Left after the review: {} Critical, {} Warning, {} Suggestion\n",
            review.left.critical, review.left.warning, review.left.suggestion
        ));
    }
    if let Some(note) = outcome.review.as_ref().and_then(suggestion_warning) {
        md.push_str(&format!("- Warnings: {note}\n"));
    }
    if let Some(entry) = entry {
        md.push_str(&format!(
            "- Blocked tasks: {}\n",
            ids_text(task_ids(entry, "blockedTasks"))
        ));
        md.push_str(&format!(
            "- Assumed tasks: {}\n",
            ids_text(task_ids(entry, "assumedTasks"))
        ));
    }
    if let Some(review) = &outcome.review {
        if !review.unfixed.is_empty() {
            md.push_str("\n### Findings left unfixed\n\n");
            for f in &review.unfixed {
                md.push_str(&format!(
                    "- {}: {} ({})\n",
                    f.level.word(),
                    one_line(&f.title),
                    one_line(&f.file)
                ));
            }
        }
    }
    md
}

/// The markdown behind "Why the loop stopped": what failed and the proof, by
/// cause. Kept under 100 KB (output is trimmed to its tail).
pub fn evidence_markdown(cause: &StopCause, line: &str, rec: &RunningRecord) -> String {
    let at = rec.current.min(rec.phases.len().saturating_sub(1));
    let (phase, built) = rec
        .phases
        .get(at)
        .map_or((1, false), |p| (p.n, p.status == PhaseStatus::Done));
    // The cause and what to do about it come before everything else, in boxes
    // the page colors (`> [!CAUTION]` red, `> [!TIP]` blue).
    let mut md = format!(
        "> [!CAUTION]\n> **Why it stopped:** {}\n>\n> {}\n\n> [!TIP]\n> **What to do next:** {}\n\n",
        reason_for(cause, rec, phase, built),
        one_line(line),
        advice_for(cause, rec)
    );
    md.push_str(&format!("## What happened\n\n{line}\n"));
    let phase_report = matches!(
        cause,
        StopCause::Refused(_)
            | StopCause::QuickCheck
            | StopCause::Commit
            | StopCause::MarkedNotCommitted(_)
            | StopCause::UnsafeFiles(_)
    );
    if phase_report {
        if let Some(outcome) = &rec.last_outcome {
            md.push_str(&report_section(outcome, rec.last_entry.as_ref()));
        }
    }
    match cause {
        StopCause::QuickCheck => {
            md.push_str("\n## The quick check\n\n");
            md.push_str(&format!("Command: `{}`\n\n", rec.setup.quick_check.trim()));
            md.push_str(&fenced(
                rec.failure_output.as_deref().unwrap_or("(no output)"),
            ));
        }
        StopCause::Commit => {
            md.push_str("\n## What git said\n\n");
            md.push_str(&fenced(
                rec.failure_output.as_deref().unwrap_or("(no output)"),
            ));
            md.push_str(
                "\nThe phase was approved, but its changes are not committed. The mark was taken back, so the spec still shows the phase open. Fix what git says, then press Continue building to try the commit again.\n",
            );
        }
        StopCause::MarkedNotCommitted(file) => {
            md.push_str("\n## What git said\n\n");
            md.push_str(&fenced(
                rec.failure_output.as_deref().unwrap_or("(no output)"),
            ));
            md.push_str(&format!(
                "\nThe phase is marked done in `{file}` (and in overview.md), but its changes are not committed, and the mark could not be taken back. Set the phase back to in progress by hand, or press Continue building: it checks every done mark against the commit log and builds this phase again.\n"
            ));
        }
        StopCause::UnsafeFiles(files) => {
            md.push_str("\n## The files\n\n");
            for file in files {
                let reason =
                    loop_commit::denied(file).unwrap_or("over 5 MB, or its size could not be read");
                md.push_str(&format!("- `{file}` ({reason})\n"));
            }
            md.push_str(
                "\nThe phase was approved, but these files were staged and the loop does not commit secrets or files over 5 MB. Nothing was marked done or committed, and everything was taken out of the index again (unless the stop line says otherwise). Remove the files, or add them to `.gitignore`, then press Continue building.\n",
            );
        }
        StopCause::Refused(_) => {
            if let Some(output) = &rec.failure_output {
                md.push_str("\n## Output\n\n");
                md.push_str(&fenced(output));
            }
        }
        StopCause::Crash | StopCause::NoSession => {
            md.push_str("\nThe agent's terminal, beside this page, shows where it ended.\n");
        }
        StopCause::Silence => {
            md.push_str("\nNothing changed in the session or the project for that long, so the loop ended the agent.\n");
            if rec.read_failures > 0 {
                md.push_str(
                    "\nThe session could not be read during that time, so it counted as silence.\n",
                );
            }
        }
        StopCause::WatcherFailed(_) => {
            md.push_str(
                "\nThe loop's own watcher stopped working, so the agent was ended. Whatever was committed stays committed; nothing more was. Press Continue building to carry on from the spec.\n",
            );
        }
        StopCause::Question if rec.setup.on_question == OnQuestion::Guess => {
            md.push_str("\nBest guess was on, but the phase asked a question it could not guess, so the loop stopped rather than wait. Answer it with Fix together with an agent, or settle it in the spec, then press Continue building.\n");
        }
        StopCause::Question => {
            md.push_str("\nThe setup says to stop when a phase asks something.\n");
        }
        StopCause::StoppedByPerson => {
            md.push_str("\nNothing was undone: the project stays as the agent left it.\n");
        }
        StopCause::ChecksRed { .. }
        | StopCause::ChecksCanceled { .. }
        | StopCause::ChecksTimeout { .. }
        | StopCause::HostTool { .. }
        | StopCause::RunMissing { .. }
        | StopCause::RunsAmbiguous { .. }
        | StopCause::NoChecks { .. }
        | StopCause::PushRefused(_)
        | StopCause::NoPullRequest { .. }
        | StopCause::NoRemoteBranch { .. } => {
            md.push_str(&loop_checks::evidence(cause, rec.failure_output.as_deref()));
        }
    }
    if !rec.own_dirty.is_empty() {
        md.push_str(
            "\n## Your own files\n\nThese files were already changed when the loop started, so the list of uncommitted files leaves them out. A file you and the agent both changed is hidden from that list too.\n\n",
        );
        for file in rec.own_dirty.iter().take(50) {
            md.push_str(&format!("- `{file}`\n"));
        }
        if rec.own_dirty.len() > 50 {
            md.push_str(&format!("- and {} more\n", rec.own_dirty.len() - 50));
        }
    }
    if md.len() > EVIDENCE_LIMIT {
        let mut cut = EVIDENCE_LIMIT;
        while !md.is_char_boundary(cut) {
            cut -= 1;
        }
        md.truncate(cut);
        md.push_str("\n\n(cut here)\n");
    }
    md
}

/// The session a loop's end is written to: the phase's own page. Never an
/// extra review round's (`round_wait`), though the window may be showing one.
fn end_sid(rec: &RunningRecord) -> Option<String> {
    rec.sid.clone().or_else(|| rec.last_sid.clone())
}

/// Whether the desktop app hosts this loop, so a stopped agent may be offered
/// again for New Session. A library host (XSI) drives its own `AgentManager`
/// and reads `Ended` as a crash, so it sets `HostOptions::library_host`; the
/// app never does.
fn offers_agent_again(rec: &RunningRecord) -> bool {
    !rec.host.library_host
}

/// Tell the page how the loop ended. A session the console no longer holds is
/// opened again once; a post the console refuses is repeated with the line
/// alone, so the page always hears the end.
fn post_end(ctx: &Ctx, rec: &RunningRecord, patch: &Value) {
    // A post writes the session's files, so it works with no server running,
    // and on Windows the agent's server has just ended with the agent. The
    // window brings the server back when it hears the loop ended, on the
    // session `LoopEnded::sid` names (this one).
    let Some(sid) = end_sid(rec) else {
        return;
    };
    if loop_tools::console_post(&ctx.console_dir, &sid, patch).ok {
        return;
    }
    let workflow = if rec.setup.review {
        "implement-review"
    } else {
        "implement"
    };
    if loop_tools::console_resume(&ctx.console_dir, &sid, workflow).ok
        && loop_tools::console_post(&ctx.console_dir, &sid, patch).ok
    {
        return;
    }
    let mut plain = patch.clone();
    if let Some(object) = plain.as_object_mut() {
        object.remove("docs");
    }
    if let Some(end) = plain.get_mut("loopEnd").and_then(Value::as_object_mut) {
        end.remove("evidence");
        end.remove("advice");
    }
    let _ = loop_tools::console_post(&ctx.console_dir, &sid, &plain);
}

/// The buttons a stopped screen offers: `can`, with Ask a question first
/// whenever Resume is offered (the person can ask before choosing), and Back
/// to the dashboard last.
fn stop_can(can: &[&str]) -> Vec<String> {
    let ask = can.contains(&"resume") && !can.contains(&"ask");
    ask.then_some("ask")
        .into_iter()
        .chain(can.iter().copied())
        .chain(["dashboard"])
        .map(String::from)
        .collect()
}

/// End the loop, the one place every stop goes through: stop the agent, mark
/// the phase stopped, write the evidence and the end to the page, clear the
/// record and tell the strip. `can` names the buttons the stop screen offers.
fn stop_loop(ctx: &Ctx, cause: StopCause, line: String, can: &[&str]) {
    // The record first: a stale caller (an older loop's watcher) finds a newer
    // record, or none, and returns without ever ending the newer loop's agent.
    let rec = {
        let mut guard = lock(&ctx.slot);
        match guard.take() {
            Some(rec) if rec.run_id == ctx.run_id => rec,
            other => {
                *guard = other;
                return;
            }
        }
    };
    ctx.agent.stop();
    let line: String = one_line(&line).chars().take(200).collect();
    // The strip goes at once, so a new Start in the gap while this stop is
    // written is not hidden by this loop's late event.
    (ctx.hooks.emit)(LoopStateEvent::ended_with(LoopEnded {
        kind: EndKind::Stopped,
        cause: Some(cause_word(&cause)),
        phase: rec.phases.get(rec.current).map_or(0, |p| p.n),
        line: line.clone(),
        warnings: rec.warnings_left.clone(),
        sid: end_sid(&rec),
    }));
    // A run that ended before any agent opened a page has none to tell: the bar
    // says why, beside New Session. At once, since a notification below can be slow.
    if offers_agent_again(&rec) && end_sid(&rec).is_none() {
        ctx.agent.offer_restart(&one_line(&line));
    }
    let mut rec = rec;
    let at = rec.current;
    // A phase already built and recorded (Stop after this phase) adds only the
    // stop; any other carries what its agent reported, if it got that far.
    let built = rec.phases[at].status == PhaseStatus::Done;
    if rec.phases[at].status == PhaseStatus::Running {
        rec.phases[at].status = PhaseStatus::Stopped;
    }
    // Only the agent's work: files that were already changed when the loop
    // started are the person's own. A file both of them changed is hidden here,
    // a known limit of comparing names.
    let uncommitted = uncommitted_files(&rec.project, &rec.own_dirty);
    let mut entry = ReportEntry {
        at: report_time(),
        phase: rec.phases[at].n,
        name: rec.phases[at].name.clone(),
        result: EntryResult::Stopped,
        line: line.clone(),
        retries: rec.phases[at].retries,
        ..ReportEntry::default()
    };
    if !built {
        entry.assumed = phase_assumptions(
            &rec.project,
            &rec.spec,
            entry.phase,
            rec.last_entry.as_ref(),
        );
        if let Some(outcome) = &rec.last_outcome {
            entry = entry.with_outcome(outcome);
        }
        entry.rounds.clone_from(&rec.phase_rounds);
    }
    if let Some(wait) = &rec.check_wait {
        let mut part = wait.stopped_part(&cause);
        part.resume.session = end_sid(&rec);
        rec.report.note_checks(entry.phase, &part);
        entry.checks = Some(part);
    }
    // What the phase ran on, as `add_entry` does for every other entry.
    if let Some(run) = rec.phase_run(at) {
        entry.strength = run.word_text().to_string();
        entry.model = run.model_text();
    }
    rec.report.entries.push(entry);
    rec.report_failure = save_report(&ctx.home, &rec.project, &rec.report).err();
    let mut evidence = evidence_with_report(&evidence_markdown(&cause, &line, &rec), &rec);
    let sent = stop_message(&cause, &Where::of(&rec, at), &line)
        .and_then(|message| notify(&rec.setup, &message));
    if let Some(reason) = sent.or_else(|| rec.notify_failure.clone()) {
        let said = notify_failed(&reason);
        evidence.push_str(&format!("\n\nAlso, {said}.\n"));
    }
    let patch = json!({
        "docs": [{
            "id": "evidence",
            "title": "Why the loop stopped, and the report so far",
            "blocks": [{ "id": "body", "state": "settled", "md": evidence }],
        }],
        "loopEnd": {
            "kind": "stopped",
            "line": line,
            "evidence": "evidence",
            "phases": phase_rows(&rec),
            "uncommitted": uncommitted,
            "boards": board_files::boards_changed(&rec.project),
            "can": stop_can(can),
            "reason": reason_for(&cause, &rec, rec.phases[at].n, built),
            // The page refuses a longer line, and a refused end is never drawn.
            "advice": advice_for(&cause, &rec)
                .chars()
                .take(300)
                .collect::<String>(),
            "recommend": stop_recommend(&cause, can),
            "phase": continue_phase(
                &rec.phases.iter().map(|p| p.n).collect::<Vec<_>>(),
                at,
                built
            ),
        },
    });
    post_end(ctx, &rec, &patch);
}

/// The phase Continue building (and Fix together) starts on, for the stop
/// screen's button lines: the stopped phase, or, when that phase was already
/// built (Stop after this phase), the next one in the run. `numbers` are the
/// run's phase numbers in order and `at` the stopped phase's index.
pub fn continue_phase(numbers: &[u32], at: usize, built: bool) -> u32 {
    let next = if built { at + 1 } else { at };
    numbers
        .get(next)
        .or_else(|| numbers.get(at))
        .copied()
        .unwrap_or(1)
}

/// The stop screen's heading: one short plain sentence saying where the loop
/// stopped and why, with no detail that could run long (the `line` under it
/// carries the detail). `built` is a phase already built and recorded.
pub fn stop_reason(cause: &StopCause, phase: u32, built: bool) -> String {
    match cause {
        StopCause::StoppedByPerson if built => {
            format!("Phase {phase} is built. The loop stopped there, as you asked.")
        }
        StopCause::StoppedByPerson => format!("You stopped the loop during Phase {phase}."),
        StopCause::Crash => format!("Phase {phase} stopped because the agent crashed."),
        StopCause::Silence => {
            format!("Phase {phase} stopped because the agent went quiet for too long.")
        }
        StopCause::NoSession => {
            format!("Phase {phase} stopped because the agent never opened its page.")
        }
        StopCause::WatcherFailed(_) => {
            format!("The loop stopped during Phase {phase} because of an error in the app.")
        }
        StopCause::Refused(_) => {
            format!("Phase {phase} stopped on a problem the loop cannot fix by itself.")
        }
        StopCause::QuickCheck => format!("Phase {phase} stopped because the quick check failed."),
        StopCause::Commit => format!("Phase {phase} is built, but git refused its commit."),
        StopCause::MarkedNotCommitted(_) => {
            format!("Phase {phase} is marked done, but its work is not committed.")
        }
        StopCause::UnsafeFiles(_) => {
            format!("Phase {phase} is built, but some files look unsafe to commit.")
        }
        StopCause::Question => format!("Phase {phase} stopped to ask you something."),
        StopCause::ChecksRed { .. }
        | StopCause::ChecksCanceled { .. }
        | StopCause::ChecksTimeout { .. }
        | StopCause::HostTool { .. }
        | StopCause::RunMissing { .. }
        | StopCause::RunsAmbiguous { .. }
        | StopCause::NoChecks { .. }
        | StopCause::PushRefused(_)
        | StopCause::NoPullRequest { .. }
        | StopCause::NoRemoteBranch { .. } => loop_checks::reason(cause, phase),
    }
}

/// Whether the loop stopped on a red it had stopped on before.
fn still_red(cause: &StopCause, rec: &RunningRecord) -> bool {
    matches!(cause, StopCause::ChecksRed { .. })
        && rec.check_wait.as_ref().is_some_and(CheckWait::still_red)
}

/// `stop_advice`, or a word on uncommitted changes for a red met again.
fn advice_for(cause: &StopCause, rec: &RunningRecord) -> String {
    if still_red(cause, rec) && !rec.own_dirty.is_empty() {
        loop_checks::STILL_RED_UNCOMMITTED.to_string()
    } else {
        stop_advice(cause, rec.last_outcome.as_ref())
    }
}

/// `stop_reason`, or its own words for a red the loop had stopped on before.
fn reason_for(cause: &StopCause, rec: &RunningRecord, phase: u32, built: bool) -> String {
    if still_red(cause, rec) {
        loop_checks::still_red_reason(phase)
    } else {
        stop_reason(cause, phase, built)
    }
}

/// What the person should do next, in one line. A phase that reported `failed`
/// and refused to go on brings its own `nextStep` (the agent that just failed
/// knows the most); without one, and for every other cause, plain words by cause.
pub fn stop_advice(cause: &StopCause, outcome: Option<&Outcome>) -> String {
    let failed = outcome.filter(|o| o.result == "failed");
    if matches!(cause, StopCause::Refused(_)) {
        let own = failed
            .and_then(|o| o.next_step.as_deref())
            .map(one_line)
            .filter(|s| !s.is_empty());
        if let Some(step) = own {
            return step;
        }
    }
    match cause {
        StopCause::Refused(_) => match failed.and_then(|o| o.reason.as_deref()) {
            Some("tests") => "Press Fix together with an agent to work through the failing tests, then press Continue building.",
            Some("findings") => "Press Fix together with an agent to settle the findings listed below, then press Continue building.",
            Some("blocked") => "Unblock the task named below (the spec or the setup may need a change), then press Continue building.",
            Some("conflict") => "Settle the conflict between the spec and the code, together with an agent or by revising the plan, then press Continue building.",
            _ => "Press Fix together with an agent: it can read the report below, sort out the problem, and then you can press Continue building.",
        }
        .to_string(),
        StopCause::QuickCheck => "Fix what the quick check printed below (Fix together with an agent can do it), then press Continue building.".to_string(),
        StopCause::Commit => "Fix what git said below, then press Continue building to try the commit again.".to_string(),
        StopCause::MarkedNotCommitted(file) => format!(
            "Set the phase back to in progress in {file} by hand, or press Continue building: it checks every done mark against the commit log."
        ),
        StopCause::UnsafeFiles(_) => "Remove the files listed below or add them to .gitignore, then press Continue building.".to_string(),
        StopCause::Question => "Press Fix together with an agent to answer the question, or settle it in the spec, then press Continue building.".to_string(),
        StopCause::Crash => "Press Continue building: nothing was undone. If it crashes again, press Fix together with an agent and read the terminal beside this page.".to_string(),
        StopCause::Silence => "Press Continue building to start the phase again. If it goes quiet again, raise the silence limit in the loop setup or press Fix together with an agent.".to_string(),
        StopCause::NoSession => "Press Continue building to try again. If the agent still never opens its page, press Fix together with an agent to see why.".to_string(),
        StopCause::WatcherFailed(_) => "Press Continue building to carry on from the spec. Whatever was committed stays committed.".to_string(),
        StopCause::StoppedByPerson => "Press Continue building when you are ready. Nothing was undone.".to_string(),
        StopCause::ChecksRed { .. }
        | StopCause::ChecksCanceled { .. }
        | StopCause::ChecksTimeout { .. }
        | StopCause::HostTool { .. }
        | StopCause::RunMissing { .. }
        | StopCause::RunsAmbiguous { .. }
        | StopCause::NoChecks { .. }
        | StopCause::PushRefused(_)
        | StopCause::NoPullRequest { .. }
        | StopCause::NoRemoteBranch { .. } => loop_checks::advice(cause),
    }
}

/// The one button the stop screen recommends, from `can` (the buttons it
/// offers). A soft stop (the agent crashed or went quiet, the person stopped
/// it, the watcher failed, the checks could not be waited out or read)
/// recommends Continue building: nothing in the work needs changing. A hard
/// stop (a refused phase, failing checks, a refused or unsafe commit or push, a
/// question) recommends Fix together with an agent, since
/// continuing would meet the same wall. When that button is not offered, the
/// first of Continue building, Fix together and Finalize that is.
pub fn stop_recommend(cause: &StopCause, can: &[&str]) -> Option<String> {
    let soft = matches!(
        cause,
        StopCause::Crash
            | StopCause::Silence
            | StopCause::NoSession
            | StopCause::StoppedByPerson
            | StopCause::WatcherFailed(_)
            | StopCause::ChecksTimeout { .. }
            | StopCause::HostTool { .. }
            | StopCause::RunMissing { .. }
            | StopCause::RunsAmbiguous { .. }
            | StopCause::NoChecks { .. }
    );
    let first = if soft { "resume" } else { "fix" };
    [first, "resume", "fix", "finalize"]
        .into_iter()
        .find(|key| can.contains(key))
        .map(String::from)
}

fn finish(ctx: &Ctx) {
    let rec = {
        let guard = lock(&ctx.slot);
        match guard.as_ref() {
            Some(rec) if rec.run_id == ctx.run_id => rec.clone(),
            _ => return,
        }
    };
    let date = chrono::Local::now().format("%Y-%m-%d").to_string();
    let spec_dir = rec.project.join(&rec.spec);
    let file = unused_summary_name(&date, |name| spec_dir.join(name).exists());
    let relative = format!("{}/{file}", rec.spec);
    let built = phase_rows(&rec).as_array().map_or(0, Vec::len);
    let line = if built == 1 {
        "The 1 phase is built".to_string()
    } else {
        format!("All {built} phases built")
    };
    // Written before Finalize starts, saying what is planned; rewritten below
    // when what happened differs, so the file never claims a Finalize that
    // did not start.
    let planned = finalize_note(&rec.setup, stop_requested(ctx), None);
    let written = write_atomic(
        &spec_dir.join(&file),
        &summary_markdown(&rec, &date, &planned),
    );
    if written.is_ok() {
        // The project holds the report now. A failure here only means the next
        // loop on this spec starts from this report, so it is not worth a stop.
        let _ = loop_report::remove(&ctx.home, &rec.project, &rec.spec);
    }
    // Stop now pressed while the summary was written: no Finalize agent starts.
    let skip_finalize = stop_requested(ctx);
    let finalize_error = if rec.setup.after_last == AfterLast::RunFinalize && !skip_finalize {
        start_with(&ctx.agent, &ctx.launch, finalize_prompt(&rec.spec)).err()
    } else {
        None
    };
    let happened = finalize_note(&rec.setup, skip_finalize, finalize_error.as_deref());
    if written.is_ok() && happened != planned {
        let _ = write_atomic(
            &spec_dir.join(&file),
            &summary_markdown(&rec, &date, &happened),
        );
    }
    // The page always hears the end; a summary that could not be written or a
    // Finalize that could not start is said in the line.
    let mut said = line.clone();
    let mut patch = json!({});
    let mut evidence = None;
    match &written {
        Ok(()) => {
            evidence = Some("loop-summary");
            patch["docs"] = json!([{
                "id": "loop-summary",
                "title": "Loop summary",
                "blocks": [{ "id": "body", "file": relative }],
            }]);
        }
        Err(e) => said = format!("{said}; the summary file could not be written ({e})"),
    }
    if let Some(e) = finalize_error {
        said = format!("{said}; Finalize could not start ({e})");
    }
    if skip_finalize && rec.setup.after_last == AfterLast::RunFinalize {
        said = format!("{said}; Finalize was not started, as you asked to stop");
    }
    let message = finished_message(&Where::of(&rec, rec.current), built);
    if let Some(reason) = notify(&rec.setup, &message).or_else(|| rec.notify_failure.clone()) {
        said = format!("{said}; {}", notify_failed(&reason));
    }
    let ended = LoopEnded {
        kind: EndKind::Finished,
        cause: None,
        phase: rec.phases.get(rec.current).map_or(0, |p| p.n),
        line: one_line(&said),
        warnings: rec.warnings_left.clone(),
        sid: end_sid(&rec),
    };
    let mut end = json!({
        "kind": "finished",
        "line": one_line(&said),
        "phases": phase_rows(&rec),
        "uncommitted": [],
        "boards": board_files::boards_changed(&rec.project),
        "can": ["finalize", "dashboard"],
    });
    if let Some(id) = evidence {
        end["evidence"] = json!(id);
    }
    patch["loopEnd"] = end;
    post_end(ctx, &rec, &patch);
    {
        let mut guard = lock(&ctx.slot);
        if guard.as_ref().is_some_and(|r| r.run_id == ctx.run_id) {
            *guard = None;
        }
    }
    (ctx.hooks.emit)(LoopStateEvent::ended_with(ended));
}

// ----------------------------------------------------- the files it writes

/// `LOOP-SUMMARY-<date>.md`, or `-2`, `-3` and so on when a report of that name
/// is already there: a second build the same day must not replace the first's.
pub fn unused_summary_name(date: &str, taken: impl Fn(&str) -> bool) -> String {
    let first = format!("LOOP-SUMMARY-{date}.md");
    if !taken(&first) {
        return first;
    }
    (2..)
        .map(|n| format!("LOOP-SUMMARY-{date}-{n}.md"))
        .find(|name| !taken(name))
        .unwrap_or(first)
}

fn levels_text(setup: &LoopSetup) -> String {
    if setup.fix_mode == FixMode::Smart {
        return "smart pick".to_string();
    }
    if setup.fix.is_empty() {
        return "no fix levels".to_string();
    }
    [FixLevel::Critical, FixLevel::Warning, FixLevel::Suggestion]
        .into_iter()
        .filter(|level| setup.fix.contains(level))
        .map(FixLevel::word)
        .collect::<Vec<_>>()
        .join(", ")
}

/// The line the app leaves under a phase's completion summary.
pub fn approval_line(date: &str, setup: &LoopSetup) -> String {
    let check = setup.quick_check.trim();
    let check = if check.is_empty() {
        "no quick check".to_string()
    } else {
        format!("quick check passed ({check})")
    };
    let review = if setup.review {
        format!("review at {}", levels_text(setup))
    } else {
        "review off".to_string()
    };
    format!("Approved by the Implementation Loop on {date}: tests passed, {check}, {review}.")
}

const SUMMARY_HEADING: &str = "## Phase Completion Summary";

/// `text` with `line` as the first line under the completion summary heading;
/// the heading and the line are appended when the file has none. The file's
/// own line endings are kept (LF when it has no CRLF).
pub fn with_approval_line(text: &str, line: &str) -> String {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = text.lines().collect();
    let heading = lines
        .iter()
        .position(|l| l.trim_end().eq_ignore_ascii_case(SUMMARY_HEADING));
    let mut out: Vec<String> = Vec::new();
    match heading {
        Some(at) => {
            out.extend(lines[..=at].iter().map(|l| l.to_string()));
            out.push(String::new());
            out.push(line.to_string());
            let mut rest = &lines[at + 1..];
            if rest.first().is_some_and(|l| l.trim().is_empty()) {
                rest = &rest[1..];
            }
            if !rest.is_empty() {
                out.push(String::new());
                out.extend(rest.iter().map(|l| l.to_string()));
            }
        }
        None => {
            out.extend(lines.iter().map(|l| l.to_string()));
            if out.last().is_some_and(|l| !l.is_empty()) {
                out.push(String::new());
            }
            out.push(SUMMARY_HEADING.to_string());
            out.push(String::new());
            out.push(line.to_string());
        }
    }
    let mut joined = out.join(eol);
    joined.push_str(eol);
    joined
}

/// A temp file's place beside `file`. Each has a name of its own: two programs
/// can save the same file at once.
fn temp_beside(file: &Path) -> PathBuf {
    static COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    file.with_file_name(format!("{name}.{}-{count}.loop-tmp", std::process::id()))
}

/// A temp file beside the target, then a rename.
pub(crate) fn write_atomic(file: &Path, text: &str) -> Result<(), String> {
    let temp = temp_beside(file);
    std::fs::write(&temp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, file).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        e.to_string()
    })
}

/// What the summary says about Finalize.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FinalizeNote {
    /// After last: Stop and offer Finalize.
    Offer,
    /// After last: Run Finalize, and it is starting.
    Starting,
    /// After last: Run Finalize, but Stop now came first.
    Skipped,
    /// After last: Run Finalize, and it could not start (why, on one line).
    Failed(String),
}

/// The Finalize note for the setup, a Stop now and a start's error.
pub fn finalize_note(setup: &LoopSetup, stopped: bool, error: Option<&str>) -> FinalizeNote {
    match (setup.after_last, stopped, error) {
        (AfterLast::OfferFinalize, _, _) => FinalizeNote::Offer,
        (AfterLast::RunFinalize, true, _) => FinalizeNote::Skipped,
        (AfterLast::RunFinalize, false, Some(e)) => FinalizeNote::Failed(one_line(e)),
        (AfterLast::RunFinalize, false, None) => FinalizeNote::Starting,
    }
}

/// `LOOP-SUMMARY-<date>.md`: the setup used, each phase, the end state and
/// what became of Finalize.
pub fn summary_markdown(rec: &RunningRecord, date: &str, finalize: &FinalizeNote) -> String {
    let setup = &rec.setup;
    let name = rec.spec.strip_prefix("specs/").unwrap_or(&rec.spec);
    let yes = |on: bool| if on { "on" } else { "off" };
    let mut md = format!(
        "# Loop report: {name}\n\nBuilt by the Implementation Loop, started {} and finished {date}.\n\n",
        rec.report.started
    );
    md.push_str("## Setup of the last run\n\n");
    md.push_str(&format!("- Review: {}\n", yes(setup.review)));
    if setup.review {
        md.push_str(&format!("- Fixes: {}\n", levels_text(setup)));
    }
    if setup.review {
        md.push_str(&format!(
            "- Review rounds per phase: {}\n",
            setup.extra_rounds()
        ));
    }
    md.push_str(&format!("- Commit each phase: {}\n", yes(setup.commit)));
    if rec.checks_off_for_run {
        md.push_str("- Push and wait for checks: off for this run\n");
    } else if setup.push_checks {
        md.push_str(&format!(
            "- Push and wait for checks: on (up to {} minutes)\n",
            setup.checks_minutes
        ));
    }
    let on_question = match setup.on_question {
        OnQuestion::Pause => "pause and wait for you",
        OnQuestion::Stop => "stop the loop",
        OnQuestion::Guess => "best guess",
    };
    md.push_str(&format!("- When a phase asks something: {on_question}\n"));
    let check = setup.quick_check.trim();
    md.push_str(&format!(
        "- Quick check: {}\n",
        if check.is_empty() {
            "none".to_string()
        } else {
            format!("`{check}`")
        }
    ));
    md.push_str(&format!(
        "- Retry once after a crash or silence: {}\n",
        yes(setup.retry_once)
    ));
    // Only whether: this file is committed, and an address may hold a token.
    md.push_str(&format!(
        "- Send a notification when it stops: {}\n\n",
        yes(!setup.notify_url.is_empty())
    ));
    md.push_str(&loop_report::body_markdown(&rec.report));
    md.push_str(&format!(
        "\n## End state\n\nPhases built by this loop: {}.\n\n",
        phase_rows(rec).as_array().map_or(0, Vec::len)
    ));
    let command = format!("`/plan2code-4-finalize {}/overview.md`", rec.spec);
    md.push_str(&match finalize {
        FinalizeNote::Starting => format!("Finalize was started in a fresh session: {command}.\n"),
        FinalizeNote::Offer => format!("Next: run Finalize with {command}.\n"),
        FinalizeNote::Skipped => format!(
            "Finalize was not started, as you asked the loop to stop. Next: run Finalize with {command}.\n"
        ),
        FinalizeNote::Failed(why) => format!(
            "Finalize could not start ({why}). Next: run Finalize with {command}.\n"
        ),
    });
    md
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::board_files::tests::{board_text, commit_everything, open_merge, write};

    /// The box-off loop's exact output, taken before the loop learned about
    /// `Loop:` lines: any new word fails these.
    mod box_off_pins {
        use super::*;

        fn pinned_record(phases: Vec<PhaseRecord>) -> RunningRecord {
            let mut rec =
                RunningRecord::new("p".into(), "specs/x".into(), LoopSetup::default(), phases);
            rec.report = LoopReport::new("specs/x", "2026-11-01 10:00");
            rec
        }

        #[test]
        fn the_start_confirm_and_prompt_read_as_before() {
            let rec = pinned_record(vec![phase(1), phase(2)]);
            assert_eq!(
                confirm_text(&rec),
                "Build 2 phases of x? No quick check is set."
            );
            let lines: Vec<(&str, String)> = confirm_lines(&rec)
                .into_iter()
                .map(|line| (line.kind, line.text))
                .collect();
            assert_eq!(
                lines,
                vec![
                    ("text", "Build 2 phases of x?".to_string()),
                    ("text", "No quick check is set.".to_string()),
                ]
            );
            assert_eq!(
                phase_prompt("specs/x", 2, &LoopSetup::default()),
                "/plan2code-3-implement-review specs/x/overview.md --web --loop --phase 2 --fix smart --guess"
            );
            assert_eq!(
                expect_patch(&LoopSetup::default()),
                json!({ "loopExpect": { "review": true, "fix": "smart", "guess": true } })
            );
        }

        #[test]
        fn open_and_blocked_tasks_are_refused_as_before() {
            let setup = LoopSetup::default();
            assert_eq!(
                refused(judge_outcome(&passed(), &status(12, 0, 1, 0), &setup)),
                "the spec disagrees: 0 blocked, 1 still open"
            );
            assert_eq!(
                refused(judge_outcome(&passed(), &status(12, 1, 0, 0), &setup)),
                "the spec disagrees: 1 blocked, 0 still open"
            );
        }

        #[test]
        fn the_summary_of_a_finished_run_reads_as_before() {
            let mut rec = pinned_record(vec![phase(1)]);
            rec.report.entries.push(ReportEntry {
                at: "2026-11-01 10:00".into(),
                phase: 1,
                name: "P1".into(),
                commit: Some("abc1234".into()),
                subject: "Add votes".into(),
                summary: "Built it".into(),
                tests: "14 pass".into(),
                reported: true,
                review_ran: true,
                ..ReportEntry::default()
            });
            assert_eq!(
                summary_markdown(&rec, "2026-11-02", &FinalizeNote::Offer),
                concat!(
                    "# Loop report: x\n\n",
                    "Built by the Implementation Loop, started 2026-11-01 10:00 and finished 2026-11-02.\n\n",
                    "## Setup of the last run\n\n",
                    "- Review: on\n",
                    "- Fixes: smart pick\n",
                    "- Review rounds per phase: 2\n",
                    "- Commit each phase: on\n",
                    "- When a phase asks something: best guess\n",
                    "- Quick check: none\n",
                    "- Retry once after a crash or silence: on\n",
                    "- Send a notification when it stops: off\n\n",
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
                    "\n## End state\n\nPhases built by this loop: 1.\n\n",
                    "Next: run Finalize with `/plan2code-4-finalize specs/x/overview.md`.\n",
                )
            );
        }
    }

    #[test]
    fn a_saved_setup_without_the_checks_keys_reads_with_the_box_off() {
        let home =
            std::env::temp_dir().join(format!("plan2code-checks-setup-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let file = home.join("loop-setup.json");
        let project = Path::new("C:/one");
        let read = |entry: Value| {
            let mut store = json!({ "schema": 1, "projects": {} });
            store["projects"][fold_key(project)] = entry;
            std::fs::write(&file, store.to_string()).unwrap();
            read_setup_from(&file, project).unwrap()
        };
        let old = read(json!({ "review": true }));
        assert!(!old.push_checks);
        assert_eq!(old.checks_minutes, 60);
        let new = read(json!({ "pushChecks": true, "checksMinutes": 90 }));
        assert!(new.push_checks);
        assert_eq!(new.checks_minutes, 90);
        let written = serde_json::to_value(&new).unwrap();
        assert_eq!(written["pushChecks"], true);
        assert_eq!(written["checksMinutes"], 90);
        assert_eq!(read(json!({ "checksMinutes": 1 })).checks_minutes, 5);
        assert_eq!(read(json!({ "checksMinutes": 999 })).checks_minutes, 240);
        let _ = std::fs::remove_dir_all(&home);
    }

    fn pushing() -> LoopSetup {
        LoopSetup {
            push_checks: true,
            ..setup()
        }
    }

    fn left_for_app(ids: &[&str]) -> Outcome {
        let mut outcome = passed();
        outcome.tasks.for_loop = ids.iter().map(|id| id.to_string()).collect();
        outcome
    }

    #[test]
    fn a_listed_loop_task_may_stay_open_with_the_box_on() {
        let ids = ["3.4".to_string()];
        assert_eq!(
            judge_outcome_with(
                &left_for_app(&["3.4"]),
                &status(13, 0, 1, 0),
                &pushing(),
                &ids
            ),
            approved()
        );
    }

    #[test]
    fn any_other_open_task_is_refused_with_the_box_on() {
        let ids = ["3.4".to_string()];
        let why = |listed: &[&str], status: Value, ids: &[String]| {
            refused(judge_outcome_with(
                &left_for_app(listed),
                &status,
                &pushing(),
                ids,
            ))
        };
        let one_open = "the spec disagrees: 0 blocked, 1 still open";
        // No Loop: line, not listed, or listed but not a Loop: task.
        assert_eq!(why(&["3.4"], status(13, 0, 1, 0), &[]), one_open);
        assert_eq!(why(&[], status(13, 0, 1, 0), &ids), one_open);
        assert_eq!(why(&["3.5"], status(13, 0, 1, 0), &ids), one_open);
        // A second open task cannot hide behind the listed one.
        let two_open = "the spec disagrees: 0 blocked, 2 still open";
        assert_eq!(why(&["3.4"], status(12, 0, 2, 0), &ids), two_open);
        assert_eq!(why(&["3.4", "3.4"], status(12, 0, 2, 0), &ids), two_open);
        assert_eq!(
            why(&["3.4"], status(12, 1, 1, 0), &ids),
            "the spec disagrees: 1 blocked, 1 still open"
        );
    }

    #[test]
    fn with_the_box_off_an_open_loop_task_is_refused_as_before() {
        assert_eq!(
            refused(judge_outcome_with(
                &left_for_app(&["3.4"]),
                &status(13, 0, 1, 0),
                &setup(),
                &["3.4".to_string()]
            )),
            "the spec disagrees: 0 blocked, 1 still open"
        );
    }

    #[test]
    fn the_stamp_names_the_loop_tasks_only_with_the_box_on_and_some_to_name() {
        let ids = ["3.4".to_string()];
        let stamp = expect_patch_with(&pushing(), &ids);
        assert_eq!(
            stamp,
            json!({ "loopExpect": { "review": true, "fix": ["critical", "warning", "suggestion"], "guess": false, "pushChecks": true, "loopTasks": ["3.4"] } })
        );
        assert!(valid_expect(&stamp["loopExpect"]));
        assert_eq!(expect_patch_with(&pushing(), &[]), expect_patch(&setup()));
        assert_eq!(expect_patch_with(&setup(), &ids), expect_patch(&setup()));
    }

    #[test]
    fn the_phase_file_is_read_only_with_the_box_on_and_a_bad_line_is_told() {
        let base = std::env::temp_dir().join(format!("plan2code-loop-ids-{}", std::process::id()));
        let spec = base.join("specs/x");
        std::fs::create_dir_all(&spec).unwrap();
        let entry = json!({ "file": "phase-1.md" });
        let ids = |setup: &LoopSetup| open_loop_tasks(&base, "specs/x", &entry, setup);
        // No file at all: with the box off it is never asked for.
        assert_eq!(ids(&setup()), Ok(Vec::new()));
        assert!(ids(&pushing()).is_err());
        let file = spec.join("phase-1.md");
        std::fs::write(
            &file,
            "- [ ] **Task 1.1:** Push\n  - Loop: push and check\n",
        )
        .unwrap();
        assert_eq!(ids(&pushing()), Ok(vec!["1.1".to_string()]));
        std::fs::write(&file, "- [ ] **Task 1.1:** Push\n  - Loop: push and chek\n").unwrap();
        let why = ids(&pushing()).expect_err("a misspelled line");
        assert!(why.starts_with("Task 1.1 has a Loop: line"), "{why}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_idle_permission_mode_is_the_last_loops_before_the_launchers() {
        let last = LastLoop {
            project: PathBuf::from("."),
            spec: "specs/x".to_string(),
            launch: (
                Agent::Builtin(crate::agents::builtin_entry("claude").unwrap()),
                None,
                None,
                PermissionMode::Bypass,
            ),
            confirmed_check: String::new(),
            confirmed_notify: String::new(),
        };
        // The person answered n in the launcher, then looped on a New Session with checks off.
        assert_eq!(
            idle_permission_mode(Some(&last), Some(PermissionMode::Checked)),
            Some(PermissionMode::Bypass)
        );
        assert_eq!(
            idle_permission_mode(None, Some(PermissionMode::Checked)),
            Some(PermissionMode::Checked)
        );
        assert_eq!(idle_permission_mode(None, None), None);
    }

    fn setup() -> LoopSetup {
        LoopSetup {
            fix_mode: FixMode::Levels,
            on_question: OnQuestion::Pause,
            ..LoopSetup::default()
        }
    }

    /// Where a message is written from, without a record behind it.
    fn at_phase(spec: &str, n: u32, of: usize) -> Where {
        Where {
            project: "plan2code".into(),
            spec: spec.strip_prefix("specs/").unwrap_or(spec).into(),
            n,
            of,
            name: format!("P{n}"),
            phase_time: Duration::from_secs(6 * 60 + 20),
            run_time: Duration::from_secs(74 * 60),
        }
    }

    #[test]
    fn the_messages_say_what_the_person_needs_to_know() {
        let at = at_phase("specs/lunch", 2, 4);
        assert_eq!(
            question_message(&at, false),
            "Plan2Code loop is waiting on plan2code / lunch: Phase 2 of 4 (P2) has a question for you to answer. Elapsed: phase 6m, run 1h 14m."
        );
        assert_eq!(
            stop_message(&StopCause::Question, &at, "ignored").unwrap(),
            "Plan2Code loop stopped on plan2code / lunch: Phase 2 of 4 (P2) has a question for you to answer. Elapsed: phase 6m, run 1h 14m."
        );
        assert_eq!(
            finished_message(&at, 3),
            "Plan2Code loop complete on plan2code / lunch: all 3 phases built. Elapsed: 1h 14m."
        );
        assert_eq!(
            finished_message(&at, 1),
            "Plan2Code loop complete on plan2code / lunch: 1 phase built. Elapsed: 1h 14m."
        );
        assert_eq!(
            stop_message(&StopCause::QuickCheck, &at, "Phase 2 stopped: tests").unwrap(),
            "Plan2Code loop stopped on plan2code / lunch at Phase 2 of 4 (P2): Phase 2 stopped: tests Elapsed: phase 6m, run 1h 14m."
        );
        assert_eq!(
            stop_message(&StopCause::StoppedByPerson, &at, "x"),
            None,
            "the person is already there"
        );
    }

    #[test]
    fn the_total_is_the_specs_last_phase_not_the_phases_left() {
        let rec = record("specs/x", vec![phase(4), phase(5)]);
        assert_eq!(Where::of(&rec, 0).phase_text(), "Phase 4 of 5 (P4)");
    }

    #[test]
    fn a_phase_message_says_what_was_done_and_what_is_next() {
        let at = at_phase("specs/lunch", 2, 4);
        let done = PhaseDone {
            tasks: Some(5),
            subject: "Add votes".into(),
            commit: Some("abc1234".into()),
            next: Some((3, "Results".into())),
        };
        assert_eq!(
            phase_message(&at, &done),
            "Plan2Code loop on plan2code / lunch: Phase 2 of 4 (P2) is complete. Done: 5 tasks, committed \"Add votes\" (abc1234). Next: Phase 3, Results. Elapsed: phase 6m, run 1h 14m."
        );
        // Commit off, the last phase, one task: nothing invented.
        let last = PhaseDone {
            tasks: Some(1),
            subject: "Add votes".into(),
            commit: None,
            next: None,
        };
        let text = phase_message(&at_phase("specs/lunch", 4, 4), &last);
        assert!(
            text.contains("Done: 1 task, \"Add votes\", not committed."),
            "{text}"
        );
        assert!(text.contains("That was the last phase."), "{text}");
        assert!(!text.contains("Next:"), "{text}");
        let bare = PhaseDone {
            tasks: None,
            subject: String::new(),
            commit: None,
            next: Some((3, String::new())),
        };
        let text = phase_message(&at, &bare);
        assert!(!text.contains("Done:"), "{text}");
        assert!(text.contains("Next: Phase 3."), "{text}");
    }

    #[test]
    fn the_phase_message_is_opt_in_and_changes_what_the_confirm_promises() {
        let mut s = setup();
        assert!(!s.notify_phases, "off by default");
        let older: LoopSetup = serde_json::from_value(json!({ "review": true })).unwrap();
        assert!(!older.notify_phases, "an older entry sends none");
        s.notify_url = "https://e.com/hook".into();
        let off = confirmed_notify(&s);
        let rec = RunningRecord::new("p".into(), "specs/x".into(), s.clone(), vec![phase(1)]);
        assert!(confirm_text(&rec).contains("When the loop needs you or ends"));
        s.notify_phases = true;
        assert_ne!(
            off,
            confirmed_notify(&s),
            "Resume asks again when the box changes"
        );
        let rec = RunningRecord::new("p".into(), "specs/x".into(), s, vec![phase(1)]);
        assert!(confirm_text(&rec)
            .contains("After each phase, when the loop needs you, or when it ends"));
    }

    #[test]
    fn the_start_confirm_as_lines_has_the_check_in_a_code_block_and_the_trunk_warning_as_a_callout()
    {
        let mut s = setup();
        s.quick_check = "npm test".into();
        s.commit = true;
        let mut rec = RunningRecord::new("p".into(), "specs/x".into(), s, vec![phase(1), phase(2)]);
        rec.branch = Some("main".into());
        let lines = confirm_lines(&rec);
        assert_eq!(lines[0].text, "Build 2 phases of x?");
        assert!(lines
            .iter()
            .any(|l| l.kind == "code" && l.text == "npm test"));
        let callout = lines
            .iter()
            .find(|l| l.kind == "callout")
            .expect("a callout");
        assert!(callout
            .text
            .contains("You are on main: every phase will commit straight to it."));
        assert!(
            lines.iter().all(|l| !l.text.contains('`')),
            "no literal backticks"
        );
        assert_eq!(
            lines.last().map(|l| l.kind),
            Some("callout"),
            "the warning reads last"
        );
        rec.setup.quick_check = String::new();
        rec.branch = Some("feature/x".into());
        let plain = confirm_lines(&rec);
        assert!(plain.iter().any(|l| l.text == "No quick check is set."));
        assert!(plain
            .iter()
            .all(|l| l.kind != "callout" && l.kind != "code"));
    }

    #[test]
    fn no_web_address_means_no_call_and_an_older_entry_reads_with_none() {
        assert_eq!(notify(&setup(), "x"), None);
        let s: LoopSetup = serde_json::from_value(json!({ "review": true })).unwrap();
        assert_eq!(s.notify_url, "");
        assert_eq!(s.notify_param, "message");
        assert_eq!(confirmed_notify(&s), "");
    }

    #[test]
    fn the_confirm_names_the_web_address_and_a_changed_one_is_told_apart() {
        let mut s = setup();
        let bare = RunningRecord::new("p".into(), "specs/x".into(), s.clone(), vec![phase(1)]);
        assert!(!confirm_text(&bare).contains("calls"));
        s.notify_url = "https://e.com/hook".into();
        let first = confirmed_notify(&s);
        let rec = RunningRecord::new("p".into(), "specs/x".into(), s.clone(), vec![phase(1)]);
        assert!(confirm_text(&rec)
            .contains("the app calls: https://e.com/hook with a message in message."));
        s.notify_param = "msg".into();
        let second = confirmed_notify(&s);
        assert_ne!(second, first);
        s.notify_kind = NotifyKind::Discord;
        assert_ne!(
            confirmed_notify(&s),
            second,
            "a changed kind is asked again"
        );
        let rec = RunningRecord::new("p".into(), "specs/x".into(), s.clone(), vec![phase(1)]);
        assert!(confirm_text(&rec).contains("the app posts to Discord at: https://e.com/hook."));
    }

    #[test]
    fn the_summary_never_holds_the_web_address() {
        let mut rec = record("specs/x", vec![phase(1)]);
        rec.setup.notify_url = "https://e.com/hook?token=secret".into();
        let md = summary_markdown(&rec, "2026-11-01", &FinalizeNote::Offer);
        assert!(md.contains("Send a notification when it stops: on"));
        assert!(!md.contains("secret"));
    }

    #[test]
    fn the_summary_says_what_became_of_finalize() {
        let mut rec = record("specs/x", vec![phase(1)]);
        assert_eq!(
            finalize_note(&rec.setup, true, Some("x")),
            FinalizeNote::Offer
        );
        rec.setup.after_last = AfterLast::RunFinalize;
        let note = |stopped, error| finalize_note(&rec.setup, stopped, error);
        assert_eq!(note(false, None), FinalizeNote::Starting);
        assert_eq!(note(true, None), FinalizeNote::Skipped);
        assert_eq!(
            note(false, Some("no\nagent")),
            FinalizeNote::Failed("no agent".into())
        );
        let md = |n: FinalizeNote| summary_markdown(&rec, "2026-11-01", &n);
        assert!(md(FinalizeNote::Starting).contains("Finalize was started in a fresh session"));
        for n in [
            FinalizeNote::Skipped,
            FinalizeNote::Failed("no agent".into()),
        ] {
            let text = md(n);
            assert!(!text.contains("was started"), "{text}");
            assert!(text
                .contains("Next: run Finalize with `/plan2code-4-finalize specs/x/overview.md`."));
        }
        assert!(md(FinalizeNote::Failed("no agent".into()))
            .contains("Finalize could not start (no agent)."));
    }

    #[test]
    fn a_new_setup_starts_on_smart_pick_and_best_guess() {
        assert_eq!(LoopSetup::default().fix_mode, FixMode::Smart);
        assert_eq!(LoopSetup::default().on_question, OnQuestion::Guess);
    }

    #[test]
    fn the_expect_patch_carries_the_setup() {
        assert_eq!(
            expect_patch(&setup()),
            json!({ "loopExpect": { "review": true, "fix": ["critical", "warning", "suggestion"], "guess": false } })
        );
        let mut smart = setup();
        smart.fix_mode = FixMode::Smart;
        smart.on_question = OnQuestion::Guess;
        assert_eq!(expect_patch(&smart)["loopExpect"]["fix"], json!("smart"));
        assert_eq!(expect_patch(&smart)["loopExpect"]["guess"], json!(true));
        let mut no_review = setup();
        no_review.review = false;
        no_review.fix = vec![FixLevel::Critical];
        assert_eq!(
            expect_patch(&no_review)["loopExpect"],
            json!({ "review": false, "fix": ["critical"], "guess": false })
        );
    }

    #[test]
    fn a_stamp_counts_only_when_whole() {
        assert!(valid_expect(
            &json!({ "review": true, "fix": "smart", "guess": false })
        ));
        assert!(valid_expect(
            &json!({ "review": true, "fix": ["critical"], "guess": true })
        ));
        for bad in [
            json!(5),
            json!({ "review": "yes", "fix": "smart", "guess": false }),
            json!({ "review": true, "guess": false }),
            json!({ "review": true, "fix": ["major"], "guess": false }),
            json!({ "review": true, "fix": "everything", "guess": false }),
        ] {
            assert!(!valid_expect(&bad), "{bad}");
        }
    }

    fn phase(n: u32) -> PhaseRecord {
        PhaseRecord {
            n,
            name: format!("P{n}"),
            status: PhaseStatus::Pending,
            commit: None,
            subject: None,
            retries: 0,
            strength: None,
        }
    }

    fn record(spec: &str, phases: Vec<PhaseRecord>) -> RunningRecord {
        RunningRecord::new(PathBuf::from("."), spec.into(), setup(), phases)
    }

    /// An approval with nothing to warn about.
    fn approved() -> Verdict {
        Verdict::Approve { warnings: vec![] }
    }

    fn status(complete: u64, blocked: u64, open: u64, assumed: u64) -> Value {
        json!({ "tasks": { "total": complete + blocked + open + assumed, "complete": complete, "blocked": blocked, "open": open, "pending": 0, "in-progress": 0, "assumed": assumed } })
    }

    fn passed() -> Outcome {
        Outcome {
            phase: 3,
            result: "passed".into(),
            subject: "Add the driver".into(),
            review: Some(ReviewPart {
                ran: true,
                recheck: true,
                ..ReviewPart::default()
            }),
            ..Outcome::default()
        }
    }

    fn finding(level: FixLevel) -> Finding {
        Finding {
            level,
            title: "t".into(),
            file: "f".into(),
            reason: None,
        }
    }

    fn refused(v: Verdict) -> String {
        match v {
            Verdict::Refuse(why) => why,
            Verdict::Approve { .. } => panic!("expected a refusal"),
        }
    }

    #[test]
    fn the_prompt_follows_review_fix_and_guess() {
        let mut s = setup();
        assert_eq!(
            phase_prompt("specs/x", 1, &s),
            "/plan2code-3-implement-review specs/x/overview.md --web --loop --phase 1 --fix critical,warning,suggestion"
        );
        s.fix = vec![FixLevel::Warning];
        s.on_question = OnQuestion::Guess;
        assert_eq!(
            phase_prompt("specs/x", 3, &s),
            "/plan2code-3-implement-review specs/x/overview.md --web --loop --phase 3 --fix warning --guess"
        );
        s.fix_mode = FixMode::Smart;
        assert!(phase_prompt("specs/x", 1, &s).contains(" --fix smart --guess"));
        s.fix.clear();
        s.fix_mode = FixMode::Levels;
        s.on_question = OnQuestion::Pause;
        assert!(!phase_prompt("specs/x", 1, &s).contains("--fix"));
        s.review = false;
        s.fix = vec![FixLevel::Critical];
        assert_eq!(
            phase_prompt("specs/x", 2, &s),
            "/plan2code-3-implement specs/x/overview.md --web --loop --phase 2"
        );
    }

    #[test]
    fn a_clean_report_that_the_spec_agrees_with_is_approved() {
        assert_eq!(
            judge_outcome(&passed(), &status(14, 0, 0, 0), &setup()),
            approved()
        );
    }

    #[test]
    fn a_failed_report_is_refused_with_its_reason() {
        let mut o = passed();
        o.result = "failed".into();
        o.reason = Some("tests".into());
        o.summary = "Opus misses the 40% target".into();
        assert_eq!(
            refused(judge_outcome(&o, &status(14, 0, 0, 0), &setup())),
            "its tests failed. The agent said: Opus misses the 40% target",
            "the reason leads, and the agent's own words follow it"
        );
        o.summary = "  ".into();
        assert_eq!(
            refused(judge_outcome(&o, &status(14, 0, 0, 0), &setup())),
            "its tests failed"
        );
        o.reason = None;
        assert_eq!(
            refused(judge_outcome(&o, &status(14, 0, 0, 0), &setup())),
            "it reported a failure"
        );
    }

    #[test]
    fn a_failed_report_that_reads_like_success_still_leads_with_why_it_failed() {
        let mut o = passed();
        o.result = "failed".into();
        o.reason = Some("findings".into());
        o.summary = "12 of 12 tasks, 77 tests pass; the re-check found 1 new warning".into();
        let review = o.review.as_mut().unwrap();
        review.left = Left {
            critical: 0,
            warning: 1,
            suggestion: 0,
        };
        let why = refused(judge_outcome(&o, &status(12, 0, 0, 0), &setup()));
        assert!(
            why.starts_with(
                "the review left findings it had to fix (1 Warning). The agent said: 12 of 12"
            ),
            "{why}"
        );
        // A reason the contract has no words for takes the agent's summary alone.
        o.reason = Some("other".into());
        o.summary = "A plan change is waiting".into();
        assert_eq!(
            refused(judge_outcome(&o, &status(12, 0, 0, 0), &setup())),
            "it reported a failure: A plan change is waiting"
        );
    }

    #[test]
    fn marks_that_disagree_with_the_report_are_refused() {
        assert!(
            refused(judge_outcome(&passed(), &status(12, 1, 0, 0), &setup()))
                .starts_with("the spec disagrees")
        );
        assert!(
            refused(judge_outcome(&passed(), &status(12, 0, 2, 0), &setup()))
                .starts_with("the spec disagrees")
        );
    }

    #[test]
    fn assumed_tasks_need_best_guess() {
        let st = status(14, 0, 0, 1);
        assert_eq!(
            refused(judge_outcome(&passed(), &st, &setup())),
            "assumed tasks without best guess"
        );
        let mut s = setup();
        s.on_question = OnQuestion::Guess;
        assert_eq!(judge_outcome(&passed(), &st, &s), approved());
    }

    #[test]
    fn review_and_recheck_must_have_run() {
        let st = status(14, 0, 0, 0);
        let mut o = passed();
        o.review = None;
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "review did not run"
        );
        o.review = Some(ReviewPart {
            ran: true,
            recheck: false,
            ..ReviewPart::default()
        });
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "the re-check did not run"
        );
        let mut s = setup();
        s.fix.clear();
        assert_eq!(judge_outcome(&o, &st, &s), approved());
        s.review = false;
        o.review = None;
        assert_eq!(judge_outcome(&o, &st, &s), approved());
    }

    #[test]
    fn critical_and_warning_left_at_a_chosen_level_refuse_but_suggestions_never_do() {
        let st = status(14, 0, 0, 0);
        let mut o = passed();
        o.review.as_mut().unwrap().left = Left {
            critical: 1,
            warning: 2,
            suggestion: 5,
        };
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "1 Critical / 2 Warning left after the re-check"
        );
        let mut s = setup();
        s.fix = vec![FixLevel::Critical];
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "1 Critical left after the re-check"
        );
        o.review.as_mut().unwrap().left = Left {
            critical: 0,
            warning: 0,
            suggestion: 5,
        };
        assert_eq!(
            judge_outcome(&o, &st, &setup()),
            Verdict::Approve {
                warnings: vec!["5 Suggestions left unfixed".into()]
            },
            "leftover Suggestions approve, with a warning"
        );
    }

    #[test]
    fn smart_pick_needs_the_triage_and_refuses_a_skipped_critical() {
        let st = status(14, 0, 0, 0);
        let mut s = setup();
        s.fix_mode = FixMode::Smart;
        s.fix.clear();
        let mut o = passed();
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "the triage did not run"
        );
        o.review.as_mut().unwrap().triage = Some(Triage {
            ran: false,
            skipped: vec![],
        });
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "the triage did not run"
        );
        o.review.as_mut().unwrap().triage = Some(Triage {
            ran: true,
            skipped: vec![finding(FixLevel::Warning), finding(FixLevel::Suggestion)],
        });
        assert_eq!(judge_outcome(&o, &st, &s), approved());
        o.review
            .as_mut()
            .unwrap()
            .triage
            .as_mut()
            .unwrap()
            .skipped
            .push(finding(FixLevel::Critical));
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "1 Critical skipped by the triage"
        );
        // Smart pick counts every level as chosen for what is left.
        o.review
            .as_mut()
            .unwrap()
            .triage
            .as_mut()
            .unwrap()
            .skipped
            .clear();
        o.review.as_mut().unwrap().left.warning = 1;
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "1 Warning left after the re-check"
        );
    }

    #[test]
    fn an_unticked_level_never_stops_the_loop_by_level() {
        let st = status(14, 0, 0, 0);
        let mut s = setup();
        s.fix = vec![FixLevel::Critical];
        let mut o = passed();
        o.review.as_mut().unwrap().left = Left {
            critical: 0,
            warning: 3,
            suggestion: 9,
        };
        assert_eq!(
            judge_outcome(&o, &st, &s),
            Verdict::Approve {
                warnings: vec!["9 Suggestions left unfixed".into()]
            }
        );
        // Smart pick counts every level as chosen, so the same leftover stops it.
        s.fix_mode = FixMode::Smart;
        o.review.as_mut().unwrap().triage = Some(Triage {
            ran: true,
            skipped: vec![],
        });
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "3 Warning left after the re-check"
        );
        o.review.as_mut().unwrap().left = Left {
            critical: 1,
            warning: 0,
            suggestion: 0,
        };
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "1 Critical left after the re-check"
        );
        o.review.as_mut().unwrap().left = Left::default();
        o.review.as_mut().unwrap().recheck = false;
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "the re-check did not run"
        );
    }

    #[test]
    fn missing_or_empty_status_data_never_reads_as_success() {
        let setup = setup();
        let why = |status: Value| refused(judge_outcome(&passed(), &status, &setup));
        assert_eq!(
            why(Value::Null),
            "the spec has no status for Phase 3",
            "a phase the spec does not show"
        );
        assert_eq!(why(json!({})), "the spec shows no task counts for Phase 3");
        assert_eq!(
            why(json!({ "tasks": { "complete": 14, "open": 0 } })),
            "the spec shows no task total for Phase 3"
        );
        assert_eq!(
            why(json!({ "tasks": { "total": 0, "complete": 0, "open": 0 } })),
            "the spec shows no tasks in Phase 3"
        );
        assert_eq!(
            why(json!({ "tasks": { "total": 14, "complete": 13, "open": 0 } })),
            "the spec shows 13 of 14 tasks done",
            "a count that does not add up, even with nothing open or blocked"
        );
    }

    #[test]
    fn a_report_whose_tests_ran_and_failed_is_refused() {
        let st = status(14, 0, 0, 0);
        let mut o = passed();
        o.tests = Some(TestsPart {
            ran: true,
            passed: false,
            summary: "3 failed
second line"
                .into(),
            ..Default::default()
        });
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "its tests ran and failed: 3 failed second line"
        );
        o.tests.as_mut().unwrap().summary.clear();
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "its tests ran and failed"
        );
        o.tests = Some(TestsPart {
            ran: false,
            passed: false,
            summary: String::new(),
            ..Default::default()
        });
        assert_eq!(judge_outcome(&o, &st, &setup()), approved());
        o.tests = None;
        assert_eq!(judge_outcome(&o, &st, &setup()), approved());
    }

    #[test]
    fn failing_tests_the_notes_expect_pass_with_a_warning_and_others_are_refused() {
        let st = status(14, 0, 0, 0);
        let mut o = passed();
        o.tests = Some(TestsPart {
            ran: true,
            passed: false,
            summary: "3 failed".into(),
            failing: vec!["a".into(), "b".into()],
            expected_failures: vec!["a".into(), "b".into()],
        });
        match judge_outcome(&o, &st, &setup()) {
            Verdict::Approve { warnings } => assert!(warnings
                .iter()
                .any(|w| w.contains("2 test(s) failed as the phase's Notes expect: a, b"))),
            other => panic!("expected approval, got {other:?}"),
        }
        o.tests.as_mut().unwrap().expected_failures = vec!["a".into()];
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "its tests ran and failed: 3 failed"
        );
        let t = o.tests.as_mut().unwrap();
        t.failing.clear();
        t.expected_failures = vec!["a".into()];
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "its tests ran and failed: 3 failed",
            "a bare expectation with no named failure never passes"
        );
    }

    #[test]
    fn blocked_tasks_and_conflicts_in_the_report_alone_do_not_refuse() {
        let mut o = passed();
        o.tasks.blocked = vec!["3.2".into()];
        o.conflicts = vec!["the spec and the code disagree".into()];
        assert_eq!(
            judge_outcome(&o, &status(14, 0, 0, 0), &setup()),
            approved(),
            "only the spec's own marks decide"
        );
    }

    #[test]
    fn the_larger_of_the_counter_and_the_unfixed_list_decides_each_level() {
        let st = status(14, 0, 0, 0);
        // The counter says none, the list holds one Critical.
        let mut o = passed();
        o.review.as_mut().unwrap().unfixed = vec![finding(FixLevel::Critical)];
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "1 Critical left after the re-check"
        );
        // The counter says one, the list is empty.
        let mut o = passed();
        o.review.as_mut().unwrap().left.critical = 1;
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "1 Critical left after the re-check"
        );
        // A leftover Warning refuses, from either source.
        let mut o = passed();
        o.review.as_mut().unwrap().unfixed = vec![finding(FixLevel::Warning); 2];
        assert_eq!(
            refused(judge_outcome(&o, &st, &setup())),
            "2 Warning left after the re-check"
        );
        // A leftover Suggestion approves with a warning, singular for one.
        let mut o = passed();
        o.review.as_mut().unwrap().unfixed = vec![finding(FixLevel::Suggestion)];
        assert_eq!(
            judge_outcome(&o, &st, &setup()),
            Verdict::Approve {
                warnings: vec!["1 Suggestion left unfixed".into()]
            }
        );
        // Levels mode: an unfixed finding of a chosen level refuses, of an
        // unchosen level does not.
        let mut s = setup();
        s.fix = vec![FixLevel::Warning];
        let mut o = passed();
        o.review.as_mut().unwrap().unfixed = vec![finding(FixLevel::Warning)];
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "1 Warning left after the re-check"
        );
        o.review.as_mut().unwrap().unfixed = vec![finding(FixLevel::Critical)];
        assert_eq!(judge_outcome(&o, &st, &s), approved());
        // Smart pick: every level counts as chosen.
        let mut s = setup();
        s.fix_mode = FixMode::Smart;
        s.fix.clear();
        let mut o = passed();
        o.review.as_mut().unwrap().triage = Some(Triage {
            ran: true,
            skipped: vec![],
        });
        o.review.as_mut().unwrap().unfixed = vec![finding(FixLevel::Warning)];
        assert_eq!(
            refused(judge_outcome(&o, &st, &s)),
            "1 Warning left after the re-check"
        );
        // All zero and an empty list still approve with nothing to say.
        let o = passed();
        assert_eq!(judge_outcome(&o, &st, &setup()), approved());
    }

    #[test]
    fn the_prompt_orders_levels_fixed_and_drops_fix_without_review() {
        let mut s = setup();
        s.fix = vec![FixLevel::Suggestion, FixLevel::Critical];
        assert!(phase_prompt("specs/x", 1, &s).ends_with(" --fix critical,suggestion"));
        s.fix_mode = FixMode::Smart;
        assert!(phase_prompt("specs/x", 1, &s).ends_with("--web --loop --phase 1 --fix smart"));
        assert!(!phase_prompt("specs/x", 1, &s).contains("critical"));
        s.review = false;
        assert_eq!(
            phase_prompt("specs/x", 1, &s),
            "/plan2code-3-implement specs/x/overview.md --web --loop --phase 1"
        );
        s.fix_mode = FixMode::Levels;
        s.on_question = OnQuestion::Guess;
        assert_eq!(
            phase_prompt("specs/x", 1, &s),
            "/plan2code-3-implement specs/x/overview.md --web --loop --phase 1 --guess"
        );
    }

    #[test]
    fn done_is_the_checklist_state_so_capital_x_and_assumed_phases_count() {
        for state in ["complete", "assumed"] {
            assert!(checklist_done(
                &json!({ "marker": "X", "checklist": state })
            ));
        }
        for state in ["pending", "in-progress", "blocked", "unknown"] {
            assert!(!checklist_done(
                &json!({ "marker": "x", "checklist": state })
            ));
        }
        assert!(!checklist_done(&json!({ "marker": "x" })));
    }

    #[test]
    fn an_unknown_result_is_not_approved() {
        let mut o = passed();
        o.result = String::new();
        assert!(refused(judge_outcome(&o, &status(14, 0, 0, 0), &setup()))
            .starts_with("the report said"));
    }

    #[test]
    fn the_first_phase_page_wins_and_other_workflows_are_ignored() {
        let rec = record("specs/x", vec![]);
        let slot: LoopSlot = Arc::new(Mutex::new(Some(rec)));
        let locked = json!({ "loop": { "driving": true } });
        note_page(&slot, "dashboard", "s0", &locked);
        assert!(lock(&slot).as_ref().unwrap().sid.is_none());
        note_page(&slot, "implement-review", "s1", &locked);
        note_page(&slot, "implement", "s2", &locked);
        let guard = lock(&slot);
        assert_eq!(guard.as_ref().unwrap().sid.as_deref(), Some("s1"));
        assert_eq!(guard.as_ref().unwrap().last_sid.as_deref(), Some("s1"));
    }

    #[test]
    fn a_page_without_the_loops_lock_or_with_a_stale_report_is_never_the_phases() {
        let rec = record("specs/x", vec![]);
        let slot: LoopSlot = Arc::new(Mutex::new(Some(rec)));
        // A plain open (no lock yet): held as a candidate, not followed.
        note_page(
            &slot,
            "implement-review",
            "plain",
            &json!({ "workflow": "implement-review" }),
        );
        assert!(lock(&slot).as_ref().unwrap().sid.is_none());
        assert_eq!(
            lock(&slot).as_ref().unwrap().page_candidate.as_deref(),
            Some("plain")
        );
        // A locked page that already holds a report belongs to an older run.
        let stale = json!({ "loop": { "driving": true }, "loopOutcome": { "phase": 1 } });
        note_page(&slot, "implement", "stale", &stale);
        assert!(lock(&slot).as_ref().unwrap().sid.is_none());
        assert_eq!(
            lock(&slot).as_ref().unwrap().page_candidate.as_deref(),
            Some("plain"),
            "a stale page is not even a candidate"
        );
        // An unreadable page (no state) is no session either.
        note_page(&slot, "implement", "gone", &Value::Null);
        assert!(lock(&slot).as_ref().unwrap().sid.is_none());
        assert_eq!(
            lock(&slot).as_ref().unwrap().page_candidate.as_deref(),
            Some("plain"),
            "an unreadable page does not replace the candidate"
        );
        // The locked page with no report is the phase's session.
        note_page(
            &slot,
            "implement",
            "s1",
            &json!({ "loop": { "driving": true } }),
        );
        let guard = lock(&slot);
        let rec = guard.as_ref().unwrap();
        assert_eq!(rec.sid.as_deref(), Some("s1"));
        assert_eq!(rec.page_candidate, None);
        assert!(page_is_this_phase(
            &json!({ "loop": { "driving": true }, "loopOutcome": null })
        ));
        assert!(!page_is_this_phase(
            &json!({ "loop": { "driving": false } })
        ));
    }

    #[test]
    fn the_first_open_question_is_named_by_its_title_or_its_body() {
        let state = json!({ "items": [
            { "id": "a", "kind": "notice", "status": "open", "title": "Just so you know" },
            { "id": "b", "kind": "choice", "status": "answered", "title": "Old one" },
            { "id": "c", "kind": "multi", "status": "open", "title": "Which to fix", "handledBy": "loop" },
            { "id": "d", "kind": "text", "status": "open", "required": false, "title": "Optional" },
            { "id": "e", "kind": "choice", "status": "open", "title": "  Which database  " },
        ] });
        assert_eq!(
            first_open_question(&state).as_deref(),
            Some("Which database")
        );
        let untitled = json!({ "items": [{ "id": "f", "kind": "text", "status": "reopened", "body": "Where do\nthe files go?" }] });
        assert_eq!(
            first_open_question(&untitled).as_deref(),
            Some("Where do the files go?")
        );
        assert_eq!(first_open_question(&json!({ "items": [] })), None);
        assert_eq!(
            stop_line(&StopCause::Question, 2, "Which database", false),
            "Phase 2 stopped: it asked a question, \"Which database\""
        );
        assert_eq!(
            stop_line(&StopCause::Question, 2, "", false),
            "Phase 2 stopped: it asked a question"
        );
    }

    #[test]
    fn the_headline_stage_picks_the_step() {
        assert_eq!(step_for_stage("Phase 3: Review"), Step::Review);
        assert_eq!(step_for_stage("Fixes"), Step::Fixes);
        assert_eq!(step_for_stage("Re-check"), Step::Recheck);
        assert_eq!(step_for_stage("Phase 3: Driver core"), Step::Build);
        assert_eq!(Step::Recheck.label(), "Re-check");
        assert_eq!(Step::WaitingOnYou.label(), "Waiting on you");
    }

    #[test]
    fn the_setup_file_entry_reads_with_kebab_values_and_a_missing_fix_mode() {
        let entry = json!({
            "review": true, "fix": ["critical", "warning"], "commit": false,
            "onQuestion": "guess", "afterLast": "run-finalize",
            "quickCheck": "npm run build", "retryOnce": false, "silenceMinutes": 30,
            "saved": "2026-11-01T00:00:00Z"
        });
        let s: LoopSetup = serde_json::from_value(entry).unwrap();
        assert_eq!(s.fix_mode, FixMode::Levels);
        assert_eq!(s.fix, vec![FixLevel::Critical, FixLevel::Warning]);
        assert_eq!(s.on_question, OnQuestion::Guess);
        assert_eq!(s.after_last, AfterLast::RunFinalize);
        assert_eq!(s.silence_minutes, 30);
    }

    #[test]
    fn an_older_entry_reads_without_phase_strengths() {
        let s: LoopSetup =
            serde_json::from_value(json!({ "review": true, "commit": false })).unwrap();
        assert!(!s.phase_strength);
        assert!(s.strengths.is_empty());
    }

    #[test]
    fn a_full_entry_with_phase_strengths_round_trips() {
        let entry = json!({
            "phaseStrength": true,
            "strengths": { "specs/lunch": [
                { "n": 2, "name": "The API", "strength": "thrifty" },
                { "n": 3, "name": "The page", "strength": "best" }
            ] }
        });
        let s: LoopSetup = serde_json::from_value(entry.clone()).unwrap();
        assert!(s.phase_strength);
        let picks = &s.strengths["specs/lunch"];
        assert_eq!(picks.len(), 2);
        assert_eq!(picks[0].strength, Strength::Thrifty);
        assert_eq!(
            picks[1],
            PhasePick {
                n: 3,
                name: "The page".to_string(),
                strength: Strength::Best
            }
        );
        let back = serde_json::to_value(&s).unwrap();
        assert_eq!(back["phaseStrength"], true);
        assert_eq!(back["strengths"], entry["strengths"]);
        let again: LoopSetup = serde_json::from_value(back).unwrap();
        assert_eq!(again, s);
    }

    #[test]
    fn the_setup_is_found_under_the_consoles_folded_key() {
        let dir = std::env::temp_dir().join(format!("plan2code-loop-setup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let project = dir.join("My Project");
        let file = dir.join("loop-setup.json");
        let store = json!({ "schema": 1, "projects": { fold_key(&project): { "quickCheck": "make", "commit": true } } });
        std::fs::write(&file, store.to_string()).unwrap();
        assert_eq!(
            read_setup_from(&file, &project).unwrap().quick_check,
            "make"
        );
        let other = read_setup_from(&file, &dir.join("elsewhere")).unwrap_err();
        assert_eq!(other, "No loop setup saved for this project");
        std::fs::write(&file, r#"{"schema":2,"projects":{}}"#).unwrap();
        assert!(read_setup_from(&file, &project).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn the_key_is_lowercase_with_backslashes_and_no_trailing_separator() {
        assert_eq!(
            fold_key(Path::new("C:/Git/Plan2Code/")),
            r"c:\git\plan2code"
        );
        assert_eq!(fold_key(Path::new(r"\\?\C:\Git\X")), r"c:\git\x");
    }

    #[test]
    fn the_approval_line_names_the_check_and_the_review() {
        let mut s = setup();
        s.quick_check = "npm run build".into();
        assert_eq!(
            approval_line("2026-11-01", &s),
            "Approved by the Implementation Loop on 2026-11-01: tests passed, quick check passed (npm run build), review at critical, warning, suggestion."
        );
        s.quick_check.clear();
        s.review = false;
        assert!(
            approval_line("2026-11-01", &s).ends_with("tests passed, no quick check, review off.")
        );
        s.review = true;
        s.fix_mode = FixMode::Smart;
        assert!(approval_line("2026-11-01", &s).ends_with("review at smart pick."));
    }

    #[test]
    fn the_approval_line_goes_first_under_the_heading_and_the_rest_stays() {
        let text = "# Phase 3\n\n## Phase Completion Summary\n\n_Filled in after implementation._\n\n## Notes\n\nx\n";
        let out = with_approval_line(text, "Approved.");
        assert_eq!(
            out,
            "# Phase 3\n\n## Phase Completion Summary\n\nApproved.\n\n_Filled in after implementation._\n\n## Notes\n\nx\n"
        );
        // A heading with nothing after it; CRLF in, CRLF out.
        assert_eq!(
            with_approval_line("a\r\n## Phase Completion Summary\r\n", "Approved."),
            "a\r\n## Phase Completion Summary\r\n\r\nApproved.\r\n"
        );
    }

    #[test]
    fn a_file_without_the_heading_gets_it_at_the_end() {
        assert_eq!(
            with_approval_line("# Phase 3\n\nbody\n", "Approved."),
            "# Phase 3\n\nbody\n\n## Phase Completion Summary\n\nApproved.\n"
        );
    }

    #[test]
    fn only_a_spec_folder_directly_under_specs_is_valid() {
        let dir = std::env::temp_dir().join(format!("plan2code-loop-spec-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("specs").join("lunch-vote")).unwrap();
        std::fs::create_dir_all(dir.join("specs").join("polish-3.2")).unwrap();
        std::fs::create_dir_all(dir.join("specs").join(".hidden")).unwrap();
        std::fs::write(dir.join("specs").join("a-file"), "x").unwrap();
        assert!(validate_spec(&dir, "specs/lunch-vote").is_ok());
        assert!(validate_spec(&dir, "specs/polish-3.2").is_ok());
        for bad in [
            "specs/.hidden",
            "specs/.",
            "specs/..",
            "specs/missing",
            "specs/a-file",
            "specs/../x",
            "specs/a/b",
            "lunch-vote",
            "specs/",
            "specs/a b",
        ] {
            assert!(validate_spec(&dir, bad).is_err(), "{bad}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_confirm_names_the_phase_count_and_the_quick_check() {
        let mut rec = record(
            "specs/lunch-vote",
            vec![phase(3), phase(4), phase(5), phase(6)],
        );
        assert_eq!(
            confirm_text(&rec),
            "Build 4 phases of lunch-vote? No quick check is set."
        );
        rec.setup.quick_check = "npm run build".into();
        assert_eq!(
            confirm_text(&rec),
            "Build 4 phases of lunch-vote? After each phase the app runs: npm run build"
        );
    }

    #[test]
    fn the_summary_lists_every_phase_its_commit_and_the_unfixed_findings() {
        let mut done = phase(3);
        done.name = "Driver | core".into();
        done.status = PhaseStatus::Done;
        done.commit = Some("a1b2c3d".into());
        done.subject = Some("Add the driver".into());
        let mut rec = record("specs/x", vec![done]);
        rec.report.entries.push(ReportEntry {
            at: "2026-11-01 10:00".into(),
            phase: 3,
            name: "Driver | core".into(),
            commit: Some("a1b2c3d".into()),
            subject: "Add the driver".into(),
            reported: true,
            review_ran: true,
            skipped: vec![Finding {
                level: FixLevel::Warning,
                title: "Rename".into(),
                file: "src/y.js".into(),
                reason: Some("Outside this phase".into()),
            }],
            ..ReportEntry::default()
        });
        rec.step = Step::Commit;
        let md = summary_markdown(&rec, "2026-11-01", &FinalizeNote::Offer);
        assert!(md.contains(
            "| Phase 3: Driver \\| core | a1b2c3d | Add the driver | 0 | 1 | 0 | 0 | 0 | 0 |"
        ));
        assert!(md.contains("- warning: Rename (`src/y.js`): Outside this phase"));
        assert!(md.contains("Next: run Finalize with `/plan2code-4-finalize specs/x/overview.md`."));
        assert!(!md.contains('\u{2014}'));
    }

    // ----------------------------------------------- failures, stops, the strip

    #[test]
    fn only_a_crash_silence_or_a_missing_console_retries_and_only_once() {
        let s = setup();
        for cause in [StopCause::Crash, StopCause::Silence, StopCause::NoSession] {
            assert!(should_retry(&cause, &s, 0), "{cause:?}");
            assert!(!should_retry(&cause, &s, 1), "{cause:?} twice");
        }
        for cause in [
            StopCause::Refused("x".into()),
            StopCause::QuickCheck,
            StopCause::Commit,
            StopCause::Question,
            StopCause::StoppedByPerson,
        ] {
            assert!(!should_retry(&cause, &s, 0), "{cause:?}");
        }
        let mut off = setup();
        off.retry_once = false;
        assert!(!should_retry(&StopCause::Crash, &off, 0));
        assert!(!should_retry(&StopCause::Silence, &off, 0));
    }

    #[test]
    fn a_question_waits_on_the_person_until_their_answer_is_with_the_agent() {
        let sent = json!({ "at": "2026-12-12T10:00:00.000Z", "text": "that one" });
        let state = |phase: &str, status: &str, items: Value| json!({ "phase": phase, "agent": { "status": status }, "items": items });
        let asked = json!({ "id": "q1", "kind": "text", "status": "open" });
        let with = |extra: Value| {
            let mut item = asked.clone();
            for (k, v) in extra.as_object().unwrap() {
                item[k] = v.clone();
            }
            item
        };
        let answered = with(json!({ "submitted": sent }));
        // Not answered: theirs, whatever the agent says it is doing.
        assert!(waits_on_person(&state(
            "collecting",
            "waiting",
            json!([asked])
        )));
        assert!(waits_on_person(&state(
            "collecting",
            "working",
            json!([asked])
        )));
        // Sent and not collected, then collected and being worked on.
        assert!(!waits_on_person(&state(
            "submitted",
            "waiting",
            json!([answered])
        )));
        assert!(!waits_on_person(&state(
            "collecting",
            "working",
            json!([answered])
        )));
        // Left open on purpose, the agent back in its wait.
        assert!(waits_on_person(&state(
            "collecting",
            "waiting",
            json!([answered])
        )));
        // Asked again under the answer, or a second question beside it.
        let note = |at: &str| json!([{ "who": "agent", "text": "Which of the two?", "at": at }]);
        let replied =
            with(json!({ "submitted": sent, "thread": note("2026-12-12T10:00:05.000Z") }));
        assert!(waits_on_person(&state(
            "collecting",
            "working",
            json!([replied])
        )));
        let before = with(json!({ "submitted": sent, "thread": note("2026-12-12T09:59:00.000Z") }));
        assert!(!waits_on_person(&state(
            "collecting",
            "working",
            json!([before])
        )));
        assert!(waits_on_person(&state(
            "collecting",
            "working",
            json!([answered, asked])
        )));
        // An answer already recorded, on a card opened again: a fresh ask.
        let again = with(
            json!({ "status": "reopened", "submitted": sent, "answer": { "text": "that one" } }),
        );
        assert!(waits_on_person(&state(
            "collecting",
            "working",
            json!([again])
        )));
        // Nothing the loop would count as a question, and a state from before `phase`.
        assert!(!waits_on_person(&state(
            "collecting",
            "waiting",
            json!([with(json!({ "required": false }))])
        )));
        assert!(!waits_on_person(&json!({})));
        assert!(waits_on_person(&json!({ "items": [asked] })));
    }

    #[test]
    fn a_question_is_an_open_required_item_the_loop_does_not_handle() {
        let item = |status: &str, extra: Value| {
            let mut v = json!({ "id": "q1", "kind": "choice", "status": status });
            if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
                for (k, val) in e {
                    o.insert(k.clone(), val.clone());
                }
            }
            json!({ "items": [v] })
        };
        assert!(open_question(&item("open", json!({}))));
        assert!(open_question(&item(
            "reopened",
            json!({ "required": true })
        )));
        assert!(!open_question(&item("answered", json!({}))));
        assert!(!open_question(&item("skipped", json!({}))));
        assert!(!open_question(&item("open", json!({ "required": false }))));
        assert!(!open_question(&item("open", json!({ "kind": "notice" }))));
        assert!(!open_question(&item(
            "open",
            json!({ "handledBy": "loop" })
        )));
        assert!(open_question(&item("open", json!({ "handledBy": null }))));
        assert!(!open_question(&json!({})));
        assert!(!open_question(&json!({ "items": [] })));
    }

    #[test]
    fn each_stop_has_its_line() {
        assert_eq!(
            stop_line(&StopCause::Crash, 3, "exit code 1", false),
            "Phase 3 stopped: the agent crashed (exit code 1)"
        );
        assert_eq!(
            stop_line(&StopCause::Crash, 3, "exit code 1", true),
            "Phase 3 stopped: the agent crashed (exit code 1) after one retry"
        );
        assert_eq!(
            stop_line(&StopCause::Silence, 2, "20", true),
            "Phase 2 stopped: the agent went silent for 20 minutes after one retry"
        );
        assert_eq!(
            stop_line(&StopCause::NoSession, 2, "", false),
            "Phase 2 stopped: the agent never opened the console"
        );
        assert_eq!(
            stop_line(&StopCause::Question, 4, "", false),
            "Phase 4 stopped: it asked a question"
        );
        assert_eq!(
            stop_line(&StopCause::QuickCheck, 4, "", false),
            "Phase 4 stopped: the quick check failed"
        );
        assert_eq!(
            stop_line(&StopCause::Commit, 4, "lint says no", false),
            "Phase 4 was not committed: lint says no. The work is uncommitted; Continue building tries the commit again"
        );
        assert_eq!(
            stop_line(
                &StopCause::MarkedNotCommitted("phase-4.md".into()),
                4,
                "",
                false
            ),
            "Phase 4 is marked done in phase-4.md but its work is not committed"
        );
        assert_eq!(
            stop_line(
                &StopCause::Refused("1 Warning left after the re-check".into()),
                2,
                "",
                false
            ),
            "Phase 2 stopped: 1 Warning left after the re-check"
        );
        assert_eq!(
            stop_line(&StopCause::StoppedByPerson, 5, "", false),
            "Stopped during Phase 5. This phase's changes stay uncommitted."
        );
    }

    #[test]
    fn the_evidence_for_a_refusal_lists_the_report_and_the_blocked_tasks() {
        let mut rec = record("specs/x", vec![phase(2)]);
        let mut outcome = passed();
        outcome.summary = "Built the screen".into();
        outcome.tests = Some(TestsPart {
            ran: true,
            passed: false,
            summary: "2 failed".into(),
            ..Default::default()
        });
        let review = outcome.review.as_mut().unwrap();
        review.left = Left {
            critical: 0,
            warning: 1,
            suggestion: 2,
        };
        review.unfixed.push(Finding {
            level: FixLevel::Warning,
            title: "Name the timer".into(),
            file: "src/x.js".into(),
            reason: None,
        });
        rec.last_outcome = Some(outcome);
        rec.last_entry = Some(json!({
            "blockedTasks": ["2.3", { "id": "2.4" }],
            "assumedTasks": []
        }));
        let cause = StopCause::Refused("1 Warning left after the re-check".into());
        let md = evidence_markdown(
            &cause,
            "Phase 2 stopped: 1 Warning left after the re-check",
            &rec,
        );
        // The cause and what to do about it come before everything else.
        assert!(md.starts_with("> [!CAUTION]\n"), "{md}");
        let caution = md.find("> [!CAUTION]").unwrap();
        let tip = md.find("> [!TIP]").expect("a what-to-do-next box");
        let happened = md.find("## What happened").unwrap();
        assert!(caution < tip && tip < happened, "{md}");
        assert!(md.contains("> **Why it stopped:** Phase 2 stopped on a problem"));
        assert!(md.contains("> Phase 2 stopped: 1 Warning left after the re-check"));
        assert!(md.contains("> **What to do next:**"));
        assert!(md.contains("- Summary: Built the screen"));
        assert!(md.contains("- Tests: 2 failed"));
        assert!(md.contains("0 Critical, 1 Warning, 2 Suggestion"));
        assert!(md.contains("- Blocked tasks: 2.3, 2.4"));
        assert!(md.contains("- Assumed tasks: none"));
        assert!(md.contains("warning: Name the timer (src/x.js)"));
    }

    #[test]
    fn the_advice_is_the_failed_phases_own_next_step_or_built_in_words_for_the_cause() {
        let mut o = passed();
        o.result = "failed".into();
        o.reason = Some("tests".into());
        o.next_step =
            Some("  Run test-deps.mjs, fix the failing range check, then continue  ".into());
        let refused = StopCause::Refused("its tests failed".into());
        assert_eq!(
            stop_advice(&refused, Some(&o)),
            "Run test-deps.mjs, fix the failing range check, then continue"
        );
        // No next step from the agent: words for its reason, then for the cause.
        o.next_step = None;
        assert!(stop_advice(&refused, Some(&o)).contains("failing tests"));
        o.reason = Some("findings".into());
        assert!(stop_advice(&refused, Some(&o)).contains("findings"));
        assert!(stop_advice(&refused, None).contains("Fix together with an agent"));
        // A next step belongs to a failed report that refused the phase, never to a
        // passed one that stopped later on a failed check.
        o.result = "passed".into();
        o.next_step = Some("Do not show this".into());
        assert!(!stop_advice(&StopCause::QuickCheck, Some(&o)).contains("Do not show this"));
        assert!(!stop_advice(&refused, Some(&o)).contains("Do not show this"));
        for cause in [
            StopCause::Crash,
            StopCause::Silence,
            StopCause::NoSession,
            StopCause::StoppedByPerson,
            StopCause::WatcherFailed("x".into()),
            refused,
            StopCause::QuickCheck,
            StopCause::Commit,
            StopCause::MarkedNotCommitted("phase-3.md".into()),
            StopCause::UnsafeFiles(vec![".env".into()]),
            StopCause::Question,
        ] {
            let advice = stop_advice(&cause, None);
            assert!(!advice.is_empty(), "{cause:?}");
            assert!(!advice.contains('\u{2014}'), "{advice}");
        }
        assert!(
            stop_advice(&StopCause::MarkedNotCommitted("phase-3.md".into()), None)
                .contains("phase-3.md")
        );
    }

    #[test]
    fn the_failed_phases_next_step_leads_the_evidence_box() {
        let mut rec = record("specs/x", vec![phase(2)]);
        let mut o = passed();
        o.result = "failed".into();
        o.reason = Some("findings".into());
        o.summary = "Built it; the re-check found 1 new warning".into();
        o.next_step = Some("Fix the unreadable range in deps.mjs, then continue".into());
        rec.last_outcome = Some(o);
        let cause = StopCause::Refused("the review left findings it had to fix".into());
        let md = evidence_markdown(
            &cause,
            "Phase 2 stopped: the review left findings it had to fix",
            &rec,
        );
        assert!(
            md.contains(
                "> **What to do next:** Fix the unreadable range in deps.mjs, then continue"
            ),
            "{md}"
        );
    }

    #[test]
    fn the_evidence_of_an_approved_phase_that_stopped_later_shows_the_suggestion_warning() {
        let mut rec = record("specs/x", vec![phase(2)]);
        let mut outcome = passed();
        outcome
            .review
            .as_mut()
            .unwrap()
            .unfixed
            .push(finding(FixLevel::Suggestion));
        rec.last_outcome = Some(outcome);
        let md = evidence_markdown(&StopCause::QuickCheck, "l", &rec);
        assert!(md.contains("- Warnings: 1 Suggestion left unfixed"), "{md}");
        rec.last_outcome = Some(passed());
        let md = evidence_markdown(&StopCause::QuickCheck, "l", &rec);
        assert!(!md.contains("Warnings"), "{md}");
    }

    #[test]
    fn the_evidence_keeps_a_failed_checks_command_and_the_tail_of_its_output() {
        let mut rec = record("specs/x", vec![phase(2)]);
        rec.setup.quick_check = "npm run build".into();
        rec.failure_output = Some(format!("{}\nerror TS2304: nope", "x".repeat(60_000)));
        let md = evidence_markdown(&StopCause::QuickCheck, "line", &rec);
        assert!(md.contains("Command: `npm run build`"));
        assert!(md.contains("error TS2304: nope"));
        assert!(md.contains("(earlier output left out)"));
        assert!(md.len() < EVIDENCE_LIMIT);
        // A refused commit keeps the hook's words.
        rec.failure_output = Some("pre-commit hook failed".into());
        let md = evidence_markdown(&StopCause::Commit, "line", &rec);
        assert!(md.contains("pre-commit hook failed"));
        assert!(md.contains("not committed"));
        // Output that holds a code fence cannot close ours early.
        rec.failure_output = Some("a ``` b".into());
        let md = evidence_markdown(&StopCause::Commit, "line", &rec);
        assert!(md.contains("a ''' b"));
    }

    #[test]
    fn a_crash_and_silence_name_nothing_the_agent_did_not_leave() {
        let rec = record("specs/x", vec![phase(2)]);
        let md = evidence_markdown(
            &StopCause::Crash,
            "Phase 2 stopped: the agent crashed (x)",
            &rec,
        );
        assert!(md.contains("terminal"));
        assert!(!md.contains("What the phase reported"));
        let md = evidence_markdown(&StopCause::Silence, "l", &rec);
        assert!(md.contains("Nothing changed"));
        assert!(!md.contains('\u{2014}'));
    }

    #[test]
    fn the_tail_cuts_on_a_character_boundary() {
        let text = "ab\u{e9}\u{e9}\u{e9}cd";
        let cut = tail(text, 5);
        assert!(cut.ends_with("cd"));
        assert_eq!(tail("short", 100), "short");
    }

    #[test]
    fn the_strip_shows_the_spec_phase_and_step() {
        let mut rec = record("specs/lunch-vote", vec![phase(4), phase(5), phase(7)]);
        rec.current = 1;
        rec.step = Step::Review;
        rec.retries_used = 1;
        rec.stop_after_phase = true;
        let event = state_event(&rec);
        assert!(event.running);
        assert_eq!(event.spec_name, "lunch-vote");
        assert_eq!(event.phase, 5);
        assert_eq!(event.phases, 7);
        assert_eq!(event.step, "Review");
        assert_eq!(event.phase_name, "P5");
        assert_eq!(event.previous_phase, None, "Phase 4 is not done");
        assert!(!event.phase_retried);
        assert_eq!(event.retries_used, 1);
        assert!(event.stop_after_phase);
        assert!(event.started_at_ms > 0);
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["specName"], "lunch-vote");
        assert_eq!(json["stopAfterPhase"], true);
        assert!(json["startedAtMs"].is_u64());
        let ended = LoopStateEvent::ended();
        assert!(!ended.running);
    }

    #[test]
    fn the_banner_hears_what_just_finished_and_whether_this_is_a_retry() {
        let mut rec = record("specs/x", vec![phase(1), phase(2)]);
        assert_eq!(state_event(&rec).previous_phase, None);
        rec.phases[0].status = PhaseStatus::Done;
        rec.phases[0].commit = Some("abc1234".into());
        rec.current = 1;
        let event = state_event(&rec);
        assert_eq!(event.previous_phase, Some(1));
        assert!(event.previous_committed);
        rec.phases[0].commit = None;
        assert!(!state_event(&rec).previous_committed);
        rec.phases[1].retries = 1;
        assert!(state_event(&rec).phase_retried);
        let json = serde_json::to_value(state_event(&rec)).unwrap();
        assert_eq!(json["phaseName"], "P2");
        assert_eq!(json["previousPhase"], 1);
        assert_eq!(json["phaseRetried"], true);
    }

    /// A local web address that hands over the first line of each call it gets.
    fn listening_address() -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let text = String::from_utf8_lossy(&buf[..n]).to_string();
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
                let first = text.lines().next().unwrap_or("").to_string();
                if tx.send(first).is_err() {
                    return;
                }
            }
        });
        (format!("http://127.0.0.1:{port}/hook"), rx)
    }

    /// A running loop on a temp project, with no session, so nothing reaches a console.
    fn notifying_loop(name: &str) -> (Ctx, std::sync::mpsc::Receiver<String>) {
        let dir = std::env::temp_dir().join(format!(
            "plan2code-loop-notify-{name}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(dir.join("specs/lunch")).unwrap();
        let report_home = dir.join("console-home");
        std::fs::create_dir_all(&report_home).unwrap();
        let _ = std::fs::remove_file(report_home.join(loop_report::REPORTS_FILE));
        let (url, calls) = listening_address();
        let mut s = setup();
        s.notify_url = url;
        s.notify_param = "msg".into();
        let rec = RunningRecord::new(dir, "specs/lunch".into(), s, vec![phase(2), phase(3)]);
        let run_id = rec.run_id;
        let slot: LoopSlot = Arc::new(Mutex::new(Some(rec)));
        let ctx = Ctx {
            slot,
            agent: Arc::new(AgentManager::new(PathBuf::from("."), Arc::new(|_| {}))),
            console_dir: PathBuf::from("."),
            home: report_home,
            launch: (
                Agent::Builtin(crate::agents::builtin_entry("claude").unwrap()),
                None,
                None,
                PermissionMode::Bypass,
            ),
            run_id,
            hooks: Arc::new(Hooks {
                emit: Box::new(|_| {}),
                attention: Box::new(|| {}),
            }),
            limits: Limits::default(),
        };
        (ctx, calls)
    }

    // ------------------------------------------------ the loop test harness
    //
    // A real throwaway git repository, the fake agent in a pseudo-terminal and
    // millisecond limits, so the loop's glue code runs end to end without a
    // mock of git.

    /// Whether `program` runs; a test that needs it says so and skips when not.
    /// On CI (`CI` is set) a missing program fails the test instead, so a
    /// runner without git or node cannot turn the tests into silent passes.
    pub(crate) fn program_ready(test: &str, program: &str) -> bool {
        let found = std::process::Command::new(program)
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success());
        if !found {
            assert!(
                std::env::var_os("CI").is_none(),
                "{test}: {program} is not on PATH"
            );
            eprintln!("SKIPPED {test}: {program} is not on PATH");
        }
        found
    }

    pub(crate) fn git_ready(test: &str) -> bool {
        program_ready(test, "git")
    }

    /// Git, node and the skill scripts (`specs.mjs`, `commit-msg.mjs`) the tick
    /// runs. The scripts are the repository's own (see `loop_tools::skill_script`).
    pub(crate) fn harness_ready(test: &str) -> bool {
        let scripts = loop_tools::skill_script("specs.mjs").is_some()
            && loop_tools::skill_script("commit-msg.mjs").is_some();
        assert!(
            scripts,
            "{test}: the skill scripts are missing from src/skill-scripts"
        );
        git_ready(test) && program_ready(test, "node")
    }

    pub(crate) fn git_in(repo: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .expect("run git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A new git repository in a unique temp folder, with `specs/lunch` (Phases
    /// 2 and 3, two open tasks each) and one commit. The console home sits
    /// beside it, in `console-home`.
    fn throwaway_repo(name: &str) -> PathBuf {
        let base =
            std::env::temp_dir().join(format!("plan2code-loop-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        let spec = repo.join("specs/lunch");
        std::fs::create_dir_all(&spec).unwrap();
        git_in(&repo, &["init", "-q"]);
        for (key, value) in [
            ("user.name", "Loop Test"),
            ("user.email", "loop@example.com"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
            // A global hooks folder must not run in a test.
            ("core.hooksPath", ".git/hooks"),
        ] {
            git_in(&repo, &["config", key, value]);
        }
        std::fs::write(
            spec.join("overview.md"),
            "# Lunch - Overview\n\n## Phase Checklist\n\n- [/] [Phase 2: P2](./phase-2.md)\n- [ ] [Phase 3: P3](./phase-3.md)\n",
        )
        .unwrap();
        for n in [2, 3] {
            std::fs::write(
                spec.join(format!("phase-{n}.md")),
                format!(
                    "# Phase {n}: P{n}\n\n**Status:** In Progress\n\n## Tasks\n\n- [ ] **Task {n}.1:** First\n- [ ] **Task {n}.2:** Second\n"
                ),
            )
            .unwrap();
        }
        git_in(&repo, &["add", "-A"]);
        git_in(&repo, &["commit", "-q", "-m", "Start the lunch spec"]);
        repo
    }

    /// Make `.git/hooks/pre-commit` refuse every commit, printing `first_line`
    /// and a second line to stderr.
    fn add_failing_hook(repo: &Path, first_line: &str) {
        let hook = repo.join(".git/hooks/pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(
            &hook,
            format!("#!/bin/sh\necho \"{first_line}\" >&2\necho \"second line\" >&2\nexit 1\n"),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// What `specs.mjs status` says about the throwaway spec.
    fn spec_status(repo: &Path) -> Value {
        loop_tools::specs_status(repo, "specs/lunch").expect("specs.mjs status")
    }

    /// Tick every task of Phase `n` off, as a finished build leaves it.
    fn finish_phase_tasks(repo: &Path, n: u32) {
        let file = repo.join(format!("specs/lunch/phase-{n}.md"));
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, text.replace("- [ ]", "- [x]")).unwrap();
    }

    /// Where `cargo build -p fake-agent` leaves the fake agent, built on first use.
    pub(crate) fn fake_agent_path() -> PathBuf {
        static BUILD: std::sync::Once = std::sync::Once::new();
        BUILD.call_once(|| {
            let status = std::process::Command::new(env!("CARGO"))
                .args(["build", "-p", "fake-agent"])
                .status()
                .expect("run cargo");
            assert!(status.success(), "could not build the fake agent");
        });
        // The test binary is in target/<profile>/deps; the fake agent is one up.
        let exe = std::env::current_exe().unwrap();
        let path = exe
            .parent()
            .and_then(|deps| deps.parent())
            .unwrap()
            .join(format!("fake-agent{}", std::env::consts::EXE_SUFFIX));
        assert!(path.exists(), "{} is missing", path.display());
        path
    }

    /// Where `cargo build -p fake-host` leaves the stand-in host tool, built on
    /// first use.
    pub(crate) fn fake_host_path() -> PathBuf {
        static BUILD: std::sync::Once = std::sync::Once::new();
        BUILD.call_once(|| {
            let status = std::process::Command::new(env!("CARGO"))
                .args(["build", "-p", "fake-host"])
                .status()
                .expect("run cargo");
            assert!(status.success(), "could not build the fake host tool");
        });
        let exe = std::env::current_exe().unwrap();
        let path = exe
            .parent()
            .and_then(|deps| deps.parent())
            .unwrap()
            .join(format!("fake-host{}", std::env::consts::EXE_SUFFIX));
        assert!(path.exists(), "{} is missing", path.display());
        path
    }

    /// The GitHub entry with the stand-in as its tool, answering from `script`
    /// (the format is in `fake-host/src/main.rs`).
    pub(crate) fn fake_host_entry(script: &Path) -> crate::hosts::HostEntry {
        let mut entry = crate::hosts::host_for_remote("https://github.com/acme/lunch")
            .expect("the GitHub entry");
        entry.program = fake_host_path().to_string_lossy().into_owned();
        entry.env = vec![(
            "FAKE_HOST_SCRIPT".to_string(),
            script.to_string_lossy().into_owned(),
        )];
        entry
    }

    /// A bare repository beside `repo`, added to it as `origin`: a real push
    /// target with no network.
    pub(crate) fn bare_remote(repo: &Path) -> PathBuf {
        let bare = repo.parent().unwrap().join("remote.git");
        std::fs::create_dir_all(&bare).unwrap();
        git_in(&bare, &["init", "-q", "--bare"]);
        git_in(repo, &["remote", "add", "origin", &bare.to_string_lossy()]);
        bare
    }

    /// The fake agent as a custom agent. The loop's tests start it this way, not
    /// through `PLAN2CODE_APP_AGENT_BIN`: that variable is process-wide, and
    /// other tests in this process read it.
    pub(crate) fn fake_agent_launch() -> Launch {
        let agent = crate::agents::CustomAgent {
            id: "fake".into(),
            name: "Fake agent".into(),
            command: fake_agent_path().to_string_lossy().into_owned(),
            args: Vec::new(),
            prompt: String::new(),
            bypass_args: Vec::new(),
            model_args: Vec::new(),
            models: Vec::new(),
        };
        (Agent::Custom(agent), None, None, PermissionMode::Bypass)
    }

    /// An agent manager for the fake agent, and everything the agents printed. The pump answers the pseudo-terminal's cursor question,
    /// as a terminal does, or Windows holds the output back.
    pub(crate) fn fake_agent_manager(folder: &Path) -> (Arc<AgentManager>, Arc<Mutex<String>>) {
        use crate::agent_manager::AgentEvent;
        let (tx, rx) = std::sync::mpsc::channel();
        let tx = Mutex::new(tx);
        let sink: crate::agent_manager::Sink = Arc::new(move |event| {
            let _ = lock(&tx).send(event);
        });
        let manager = Arc::new(AgentManager::new(folder.to_path_buf(), sink));
        let seen = Arc::new(Mutex::new(String::new()));
        let (weak, log) = (Arc::downgrade(&manager), Arc::clone(&seen));
        thread::spawn(move || {
            for event in rx {
                if let AgentEvent::Output(bytes) = event {
                    let text = String::from_utf8_lossy(&bytes).into_owned();
                    if text.contains("[6n") {
                        if let Some(manager) = weak.upgrade() {
                            let _ = manager.input(b"\x1b[1;1R");
                        }
                    }
                    lock(&log).push_str(&text);
                }
            }
        });
        (manager, seen)
    }

    /// Poll until `ready`; the wait ends on state, not on a fixed sleep.
    pub(crate) fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            if ready() {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!("never saw {what}");
    }

    /// `running_loop` with the fake agent's output as well.
    fn running_loop_seen(repo: &Path, limits: Limits) -> (Ctx, PathBuf, Arc<Mutex<String>>) {
        let home = repo.parent().unwrap().join("console-home");
        std::fs::create_dir_all(home.join("sessions/s1")).unwrap();
        std::fs::write(home.join("sessions/s1/state.json"), "{\"schema\":1}").unwrap();
        let (agent, seen) = fake_agent_manager(repo);
        let mut rec = RunningRecord::new(
            repo.to_path_buf(),
            "specs/lunch".into(),
            setup(),
            vec![phase(2), phase(3)],
        );
        rec.sid = Some("s1".into());
        rec.last_sid = Some("s1".into());
        // What a phase start reads from the clean throwaway repo.
        rec.phase_baseline = Some(Vec::new());
        let run_id = rec.run_id;
        let ctx = Ctx {
            slot: Arc::new(Mutex::new(Some(rec))),
            agent,
            console_dir: PathBuf::from("."),
            home: home.clone(),
            launch: fake_agent_launch(),
            run_id,
            hooks: Arc::new(Hooks {
                emit: Box::new(|_| {}),
                attention: Box::new(|| {}),
            }),
            limits,
        };
        (ctx, home, seen)
    }

    /// A loop on the throwaway repo, session `s1` open, the given limits and
    /// the fake agent: what `notifying_loop` is, with real git behind it.
    fn running_loop(repo: &Path, limits: Limits) -> (Ctx, PathBuf) {
        let (ctx, home, _) = running_loop_seen(repo, limits);
        (ctx, home)
    }

    /// Replace session `s1`'s `state.json`, whole, as the console does
    /// (with the schema number the reader insists on).
    fn write_session(home: &Path, mut state: Value) {
        state["schema"] = json!(crate::session_reader::SCHEMA);
        let dir = home.join("sessions/s1");
        std::fs::write(dir.join("state.json.tmp"), state.to_string()).unwrap();
        std::fs::rename(dir.join("state.json.tmp"), dir.join("state.json")).unwrap();
    }

    /// A phase report that passes every check.
    fn good_report(phase: u32) -> Value {
        json!({
            "phase": phase,
            "result": "passed",
            "summary": "Built it",
            "subject": "Add the driver",
            "tests": { "ran": true, "passed": true, "summary": "ok" },
            "review": { "ran": true, "recheck": true },
            "tasks": { "blocked": [], "assumed": [] },
        })
    }

    fn end_the_test(ctx: &Ctx) {
        ctx.agent.stop();
        *lock(&ctx.slot) = None;
    }

    /// The last entry of the loop's saved report, once the loop has ended.
    fn last_entry_saved(home: &Path, repo: &Path) -> ReportEntry {
        loop_report::load(home, repo, "specs/lunch")
            .expect("a saved report")
            .entries
            .last()
            .cloned()
            .expect("an entry")
    }

    #[test]
    fn the_default_limits_are_the_watchers_own_constants() {
        let limits = Limits::default();
        assert_eq!(limits.watch_every, Duration::from_secs(2));
        assert_eq!(limits.notice_wait, Duration::from_secs(180));
        assert_eq!(limits.activity_every, Duration::from_secs(30));
    }

    #[test]
    fn a_throwaway_repo_has_the_spec_and_a_failing_hook_stops_a_commit() {
        if !harness_ready("throwaway repo") {
            return;
        }
        let repo = throwaway_repo("harness");
        let status = spec_status(&repo);
        assert_eq!(status["phases"].as_array().unwrap().len(), 2);
        assert_eq!(status["phases"][0]["tasks"]["open"], 2);
        add_failing_hook(&repo, "hook says no");
        std::fs::write(repo.join("new.txt"), "x").unwrap();
        let added = loop_tools::git_add_listed(&repo, &loop_tools::git_changed(&repo).unwrap());
        assert!(added.ok);
        let done = loop_tools::git_commit(&repo, "Add new\n\nAI Assisted");
        assert!(!done.ok);
        assert!(done.output.starts_with("hook says no"), "{}", done.output);
    }

    #[test]
    fn a_good_report_passes_marks_the_phase_done_and_commits_it() {
        if !harness_ready("good report") {
            return;
        }
        let repo = throwaway_repo("good-report");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx), "the loop goes on to Phase 3");
        {
            let guard = lock(&ctx.slot);
            let rec = guard.as_ref().unwrap();
            assert_eq!(rec.current, 1);
            assert_eq!(rec.phases[0].status, PhaseStatus::Done);
            let head = git_in(&repo, &["rev-parse", "--short", "HEAD"]);
            assert_eq!(rec.phases[0].commit.as_deref(), Some(head.as_str()));
            assert_eq!(rec.phases[0].subject.as_deref(), Some("Add the driver"));
        }
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "x");
        end_the_test(&ctx);
    }

    #[test]
    fn with_the_box_on_the_stamp_names_the_loop_task_and_the_phase_passes_with_it_open() {
        if !harness_ready("loop task") {
            return;
        }
        let repo = throwaway_repo("loop-task");
        let (mut ctx, home) = running_loop(&repo, Limits::default());
        let posts = record_posts(&mut ctx);
        lock(&ctx.slot).as_mut().unwrap().setup.push_checks = true;
        let file = repo.join("specs/lunch/phase-2.md");
        let text = std::fs::read_to_string(&file).unwrap();
        let text = text.replace("Second\n", "Second\n  - Loop: push and check\n");
        std::fs::write(&file, &text).unwrap();
        // A line that does not read yet: nothing is stamped.
        std::fs::write(&file, text.replace("push and check", "push and chek")).unwrap();
        write_session(&home, json!({ "loop": { "driving": true } }));
        assert!(tick(&ctx));
        assert!(!posts.exists(), "no stamp without the Loop tasks");
        std::fs::write(&file, &text).unwrap();
        assert!(tick(&ctx));
        let posted = std::fs::read_to_string(&posts).expect("the stamp");
        let stamp: Value = serde_json::from_str(posted.lines().next().unwrap()).unwrap();
        assert_eq!(stamp["loopExpect"]["pushChecks"], true);
        assert_eq!(stamp["loopExpect"]["loopTasks"], json!(["2.2"]));

        std::fs::write(&file, text.replace("- [ ] **Task 2.1", "- [x] **Task 2.1")).unwrap();
        let mut report = good_report(2);
        report["tasks"]["forLoop"] = json!(["2.2"]);
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(tick(&ctx), "the phase passes, and the app does the task");
        assert_eq!(lock(&ctx.slot).as_ref().unwrap().step, Step::Checks);
        end_the_test(&ctx);
    }

    #[test]
    fn a_passing_phase_calls_the_web_address_only_when_the_box_is_on() {
        if !harness_ready("phase message") {
            return;
        }
        for (on, name) in [(true, "phase-message-on"), (false, "phase-message-off")] {
            let repo = throwaway_repo(name);
            let (ctx, home) = running_loop(&repo, Limits::default());
            let (url, calls) = listening_address();
            {
                let mut guard = lock(&ctx.slot);
                let setup = &mut guard.as_mut().unwrap().setup;
                setup.notify_url = url;
                setup.notify_param = "msg".into();
                setup.notify_phases = on;
            }
            finish_phase_tasks(&repo, 2);
            write_session(&home, json!({ "loopOutcome": good_report(2) }));
            assert!(tick(&ctx), "the loop goes on to Phase 3");
            if on {
                let call = calls.recv_timeout(CALL_WAIT).unwrap();
                assert!(call.contains("is%20complete."), "{call}");
                assert!(call.contains("Phase%202%20of%203%20"), "{call}");
                assert!(call.contains("Add%20the%20driver"), "{call}");
                assert!(call.contains("Next%3A%20Phase%203"), "{call}");
            } else {
                assert!(calls.recv_timeout(QUIET).is_err(), "the box is off");
            }
            end_the_test(&ctx);
        }
    }

    #[test]
    fn under_best_guess_a_question_stops_the_phase_at_once_naming_it() {
        if !git_ready("guess question") {
            return;
        }
        let repo = throwaway_repo("guess-question");
        let (ctx, home) = running_loop(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().setup.on_question = OnQuestion::Guess;
        // The loop's own cards never stop it.
        write_session(
            &home,
            json!({ "loop": { "driving": true }, "items": [
                { "id": "fixes", "kind": "multi", "status": "answered", "title": "Which to fix", "handledBy": "loop" },
            ] }),
        );
        assert!(tick(&ctx), "nothing to answer yet");
        write_session(
            &home,
            json!({ "loop": { "driving": true }, "items": [
                { "id": "q1", "kind": "choice", "status": "open", "title": "Which database" },
            ] }),
        );
        assert!(!tick(&ctx), "the question stops the loop on the first look");
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(
            entry.line,
            "Phase 2 stopped: it asked a question, \"Which database\""
        );
    }

    #[test]
    fn a_page_announced_before_the_lock_is_followed_once_the_lock_shows() {
        if !git_ready("candidate page") {
            return;
        }
        let repo = throwaway_repo("candidate-page");
        let (ctx, home) = running_loop(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().sid = None;
        // The skill's first, plain open announces the page before `open --loop`.
        write_session(&home, json!({ "workflow": "implement-review" }));
        note_page(
            &ctx.slot,
            "implement-review",
            "s1",
            &json!({ "workflow": "implement-review" }),
        );
        assert!(tick(&ctx));
        assert!(
            lock(&ctx.slot).as_ref().unwrap().sid.is_none(),
            "not locked yet"
        );
        // `open --loop` locks it: the next look follows it.
        write_session(
            &home,
            json!({ "workflow": "implement-review", "loop": { "driving": true } }),
        );
        assert!(tick(&ctx));
        assert_eq!(lock(&ctx.slot).as_ref().unwrap().sid.as_deref(), Some("s1"));
        end_the_test(&ctx);
    }

    #[test]
    fn the_commit_takes_only_the_files_the_phase_changed() {
        if !harness_ready("own files") {
            return;
        }
        let repo = throwaway_repo("own-files");
        let (ctx, home) = running_loop(&repo, Limits::default());
        // The person's own change, there before the phase began.
        std::fs::write(repo.join("mine.txt"), "the person's").unwrap();
        start_phase(&ctx, 0).expect("start the fake agent");
        assert_eq!(
            lock(&ctx.slot).as_ref().unwrap().phase_baseline.as_deref(),
            Some(&["mine.txt".to_string()][..])
        );
        let locked = json!({ "loop": { "driving": true } });
        write_session(&home, locked.clone());
        note_page(&ctx.slot, "implement-review", "s1", &locked);
        // The agent's work.
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join("agent.txt"), "built").unwrap();
        write_session(
            &home,
            json!({ "loop": { "driving": true }, "loopOutcome": good_report(2) }),
        );
        assert!(tick(&ctx), "the loop goes on to Phase 3");
        let shown = git_in(&repo, &["show", "--name-only", "--format=", "HEAD"]);
        assert!(shown.contains("agent.txt"), "{shown}");
        assert!(shown.contains("specs/lunch/phase-2.md"), "{shown}");
        assert!(!shown.contains("mine.txt"), "{shown}");
        assert_eq!(git_in(&repo, &["status", "--porcelain"]), "?? mine.txt");
        end_the_test(&ctx);
    }

    #[test]
    fn a_phase_whose_start_could_not_list_the_tree_commits_nothing() {
        if !harness_ready("no baseline") {
            return;
        }
        let repo = throwaway_repo("no-baseline");
        let (ctx, home) = running_loop(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().phase_baseline = None;
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join("agent.txt"), "built").unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        let head = git_in(&repo, &["rev-parse", "HEAD"]);
        assert!(!tick(&ctx), "the commit stops the loop");
        assert_eq!(
            git_in(&repo, &["rev-parse", "HEAD"]),
            head,
            "nothing committed"
        );
        assert_eq!(git_in(&repo, &["diff", "--cached", "--name-only"]), "");
        let entry = last_entry_saved(&home, &repo);
        assert!(
            entry.line.contains(loop_commit::OWN_FILES_UNKNOWN),
            "{}",
            entry.line
        );
    }

    #[test]
    fn a_phase_that_never_opens_its_console_stops_with_that_cause() {
        if !git_ready("no session") {
            return;
        }
        let repo = throwaway_repo("no-session");
        let limits = Limits {
            notice_wait: Duration::ZERO,
            ..Limits::default()
        };
        let (ctx, home) = running_loop(&repo, limits);
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            rec.sid = None;
            rec.setup.retry_once = false;
        }
        assert!(!tick(&ctx), "the loop is over");
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(
            entry.line,
            "Phase 2 stopped: the agent never opened the console"
        );
    }

    /// The dashboard (or the last end screen) is still up then, and no page is
    /// told: without an ended agent the window has no New Session to press.
    #[test]
    fn a_loop_that_ends_before_any_page_opens_offers_its_agent_again_and_says_why() {
        if !harness_ready("no page") {
            return;
        }
        let ended_after = |last_sid: Option<&str>, xsi: bool| {
            let name = match (last_sid.is_some(), xsi) {
                (true, _) => "told",
                (false, false) => "untold",
                (false, true) => "xsi",
            };
            let repo = throwaway_repo(&format!("no-page-{name}"));
            let (ctx, home) = running_loop(&repo, Limits::default());
            start_with(&ctx.agent, &ctx.launch, "go".into()).unwrap();
            {
                let mut guard = lock(&ctx.slot);
                let rec = guard.as_mut().unwrap();
                rec.sid = None;
                rec.last_sid = last_sid.map(String::from);
                rec.stop_now = true;
                if xsi {
                    // What XSI's loop host sets on every run it drives.
                    rec.host = HostOptions {
                        prompt_line: Some("one more line".into()),
                        warnings_go_on: true,
                        library_host: true,
                    };
                }
            }
            assert!(!tick(&ctx), "the loop is over");
            assert_eq!(last_entry_saved(&home, &repo).result, EntryResult::Stopped);
            let seen = ctx.agent.snapshot().state;
            end_the_test(&ctx);
            seen
        };
        assert_eq!(
            ended_after(None, false),
            AgentState::Ended {
                reason: "Stopped during Phase 2. This phase's changes stay uncommitted".into()
            }
        );
        assert_eq!(
            ended_after(Some("s1"), false),
            AgentState::Idle,
            "a page that was told has its own buttons"
        );
        assert_eq!(
            ended_after(None, true),
            AgentState::Idle,
            "XSI's loop host reads Ended as its agent's end, so it is never offered"
        );
    }

    #[test]
    fn a_crashed_agent_gets_one_retry_and_then_the_loop_stops() {
        if !git_ready("crash") {
            return;
        }
        let repo = throwaway_repo("crash");
        let (ctx, home, seen) = running_loop_seen(&repo, Limits::default());
        let ready = |count: usize| {
            wait_until("the fake agent ready", || {
                lock(&seen).matches("FAKE-AGENT ready").count() >= count
            })
        };
        let crash = || {
            ctx.agent.input(b"EXIT 3\r").unwrap();
            wait_until("the agent ended", || {
                matches!(ctx.agent.snapshot().state, AgentState::Ended { .. })
            });
        };
        start_phase(&ctx, 0).expect("start the fake agent");
        ready(1);
        crash();
        assert!(tick(&ctx), "the first crash is retried");
        {
            let guard = lock(&ctx.slot);
            let rec = guard.as_ref().unwrap();
            assert_eq!(rec.phases[0].retries, 1);
            assert_eq!(rec.retries_used, 1);
            assert_eq!(rec.phases[0].status, PhaseStatus::Running);
        }
        ready(2);
        crash();
        assert!(!tick(&ctx), "the second crash stops the loop");
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert!(entry.line.contains("the agent crashed"), "{}", entry.line);
        assert!(entry.line.ends_with("after one retry"), "{}", entry.line);
    }

    fn strength_rows() -> BTreeMap<String, StrengthRow> {
        let row = |model: &str, effort: Option<&str>| StrengthRow {
            model: model.into(),
            effort: effort.map(str::to_string),
        };
        BTreeMap::from([
            ("thrifty".to_string(), row("sonnet", Some("low"))),
            ("balanced".to_string(), row("opus", Some("medium"))),
            ("best".to_string(), row("opus", Some("high"))),
        ])
    }

    /// Turn Set strength per phase on for the harness loop: the phases'
    /// words, the rows an agent maps and a launch model for Match my session.
    fn with_strengths(ctx: &Ctx, words: &[Option<Strength>]) {
        let mut guard = lock(&ctx.slot);
        let rec = guard.as_mut().unwrap();
        rec.setup.phase_strength = true;
        rec.strength_rows = strength_rows();
        rec.launch_model = Some("haiku".into());
        for (phase, word) in rec.phases.iter_mut().zip(words) {
            phase.strength = *word;
        }
    }

    #[test]
    fn a_thrifty_phase_starts_on_its_strength_and_a_retry_steps_it_up() {
        if !git_ready("strength retry") {
            return;
        }
        let repo = throwaway_repo("strength-retry");
        let (ctx, home, seen) = running_loop_seen(&repo, Limits::default());
        with_strengths(&ctx, &[Some(Strength::Thrifty), Some(Strength::Best)]);
        let ready = |count: usize| {
            wait_until("the fake agent ready", || {
                lock(&seen).matches("FAKE-AGENT ready").count() >= count
            })
        };
        start_phase(&ctx, 0).expect("start the fake agent");
        ready(1);
        ctx.agent.input(b"ENV PLAN2CODE_LOOP_STRENGTH\r").unwrap();
        wait_until("the strength env", || {
            lock(&seen).contains("ENV PLAN2CODE_LOOP_STRENGTH=thrifty")
        });
        ctx.agent.input(b"ENV PLAN2CODE_UNATTENDED\r").unwrap();
        wait_until("the unattended env", || {
            lock(&seen).contains("ENV PLAN2CODE_UNATTENDED=1")
        });
        // The strip says what the phase runs on.
        let event = state_event(lock(&ctx.slot).as_ref().unwrap());
        assert_eq!(event.strength.as_deref(), Some("thrifty"));
        assert_eq!(event.model.as_deref(), Some("sonnet"));
        assert_eq!(event.effort.as_deref(), Some("low"));
        // The stored launch choice is the loop's own, not the phase's.
        let (_, model, _, _) = ctx.agent.launch_choice().unwrap();
        assert_eq!(model, None);

        ctx.agent.input(b"EXIT 3\r").unwrap();
        wait_until("the agent ended", || {
            matches!(ctx.agent.snapshot().state, AgentState::Ended { .. })
        });
        assert!(tick(&ctx), "the crash is retried");
        {
            let guard = lock(&ctx.slot);
            let rec = guard.as_ref().unwrap();
            assert_eq!(rec.phases[0].strength, Some(Strength::Balanced));
            let entry = rec.report.entries.last().unwrap();
            assert_eq!(entry.result, EntryResult::Retried);
            assert_eq!(entry.strength, "Balanced");
            assert_eq!(entry.model, "opus, medium");
        }
        ready(2);
        ctx.agent.input(b"ENV PLAN2CODE_LOOP_STRENGTH\r").unwrap();
        wait_until("the stepped-up env", || {
            lock(&seen).contains("ENV PLAN2CODE_LOOP_STRENGTH=balanced")
        });
        let saved = loop_report::load(&home, &repo, "specs/lunch").expect("a saved report");
        assert_eq!(saved.entries.last().unwrap().strength, "Balanced");
        end_the_test(&ctx);
    }

    #[test]
    fn a_loop_with_the_toggle_off_starts_every_phase_without_the_strength_env() {
        if !git_ready("strength off") {
            return;
        }
        let repo = throwaway_repo("strength-off");
        let (ctx, _home, seen) = running_loop_seen(&repo, Limits::default());
        {
            // The words are there, but the toggle is off: they are ignored.
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            rec.strength_rows = strength_rows();
            rec.phases[0].strength = Some(Strength::Best);
            assert!(rec.phase_run(0).is_none());
        }
        start_phase(&ctx, 0).expect("start the fake agent");
        wait_until("the fake agent ready", || {
            lock(&seen).contains("FAKE-AGENT ready")
        });
        ctx.agent.input(b"ENV PLAN2CODE_LOOP_STRENGTH\r").unwrap();
        wait_until("the env line", || {
            lock(&seen).contains("ENV PLAN2CODE_LOOP_STRENGTH=\r")
        });
        // Nobody watches this phase either.
        ctx.agent.input(b"ENV PLAN2CODE_UNATTENDED\r").unwrap();
        wait_until("the unattended env", || {
            lock(&seen).contains("ENV PLAN2CODE_UNATTENDED=1")
        });
        let event = state_event(lock(&ctx.slot).as_ref().unwrap());
        assert_eq!(
            (event.strength, event.model, event.effort),
            (None, None, None)
        );
        end_the_test(&ctx);
    }

    #[test]
    fn fix_it_by_hand_and_finalize_never_pass_the_strength_env() {
        if !git_ready("strength fix") {
            return;
        }
        let repo = throwaway_repo("strength-fix");
        let (ctx, _home, seen) = running_loop_seen(&repo, Limits::default());
        with_strengths(&ctx, &[Some(Strength::Thrifty), None]);
        start_phase(&ctx, 0).expect("start the fake agent");
        wait_until("the phase agent ready", || {
            lock(&seen).matches("FAKE-AGENT ready").count() >= 1
        });
        for (round, prompt) in [fix_prompt("specs/lunch"), finalize_prompt("specs/lunch")]
            .into_iter()
            .enumerate()
        {
            start_with(&ctx.agent, &ctx.launch, prompt).unwrap();
            wait_until("the next agent ready", || {
                lock(&seen).matches("FAKE-AGENT ready").count() >= round + 2
            });
            ctx.agent.input(b"ENV PLAN2CODE_LOOP_STRENGTH\r").unwrap();
            wait_until("the env line", || {
                lock(&seen).matches("PLAN2CODE_LOOP_STRENGTH=\r").count() > round
            });
        }
        assert!(!lock(&seen).contains("PLAN2CODE_LOOP_STRENGTH=thrifty"));
        end_the_test(&ctx);
    }

    #[test]
    fn a_retry_steps_best_stays_and_a_partly_mapped_agent_skips_to_its_next_word() {
        let mut rec = record("specs/x", vec![phase(1), phase(2), phase(3), phase(4)]);
        rec.strength_rows = strength_rows();
        rec.phases[0].strength = Some(Strength::Thrifty);
        rec.phases[1].strength = Some(Strength::Balanced);
        rec.phases[2].strength = Some(Strength::Best);
        for i in 0..4 {
            rec.step_strength_up(i);
        }
        assert_eq!(rec.phases[0].strength, Some(Strength::Balanced));
        assert_eq!(rec.phases[1].strength, Some(Strength::Best));
        assert_eq!(rec.phases[2].strength, Some(Strength::Best), "Best stays");
        assert_eq!(rec.phases[3].strength, None, "Match my session stays");

        // An agent that maps only Thrifty and Best skips the gap, and stays
        // when nothing above is mapped.
        rec.strength_rows.remove("balanced");
        rec.phases[0].strength = Some(Strength::Thrifty);
        rec.step_strength_up(0);
        assert_eq!(rec.phases[0].strength, Some(Strength::Best));
        rec.strength_rows.remove("best");
        rec.phases[1].strength = Some(Strength::Thrifty);
        rec.step_strength_up(1);
        assert_eq!(rec.phases[1].strength, Some(Strength::Thrifty));
    }

    #[test]
    fn the_strip_says_a_match_my_session_phase_runs_on_the_launch_model() {
        let mut rec = record("specs/x", vec![phase(1)]);
        rec.setup.phase_strength = true;
        rec.strength_rows = strength_rows();
        rec.launch_model = Some("opus".into());
        rec.launch_effort = Some("high".into());
        let event = state_event(&rec);
        assert_eq!(event.strength, None);
        assert_eq!(event.model.as_deref(), Some("opus"));
        assert_eq!(event.effort.as_deref(), Some("high"));
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["model"], "opus");
        assert!(json["strength"].is_null());
        // A pick the agent does not map runs on the launch choice too.
        rec.strength_rows.clear();
        rec.phases[0].strength = Some(Strength::Thrifty);
        assert_eq!(rec.phase_run(0).unwrap().strength, None);
    }

    #[test]
    fn a_stopped_phase_entry_says_what_it_ran_on() {
        if !git_ready("stopped ran on") {
            return;
        }
        let repo = throwaway_repo("stopped-ran-on");
        let limits = Limits {
            notice_wait: Duration::ZERO,
            ..Limits::default()
        };
        let (ctx, home) = running_loop(&repo, limits);
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            rec.sid = None;
            rec.setup.retry_once = false;
            rec.setup.phase_strength = true;
            rec.phases[rec.current].strength = Some(Strength::Thrifty);
            rec.strength_rows.insert(
                "thrifty".to_string(),
                StrengthRow {
                    model: "sonnet".to_string(),
                    effort: Some("low".to_string()),
                },
            );
        }
        assert!(!tick(&ctx), "the loop is over");
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(entry.strength, "Thrifty");
        assert_eq!(entry.model, "sonnet, low");
    }

    #[test]
    fn a_refused_commit_stops_the_loop() {
        if !harness_ready("refused commit") {
            return;
        }
        let repo = throwaway_repo("refused-commit");
        add_failing_hook(&repo, "lint says no");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        let before = std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(
            entry.line,
            "Phase 2 was not committed: lint says no. The work is uncommitted; Continue building tries the commit again"
        );
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Start the lunch spec",
            "nothing was committed"
        );
        // The mark was taken back: the phase is open and its file is as the
        // agent left it.
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
        assert_eq!(
            std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap(),
            before
        );
        let status = git_in(&repo, &["status", "--porcelain"]);
        assert!(status.contains("specs/lunch/phase-2.md"), "{status}");
        assert_eq!(
            git_in(&repo, &["diff", "--cached", "--name-only"]),
            "",
            "nothing stays staged"
        );
        let saved = loop_report::load(&home, &repo, "specs/lunch").unwrap();
        assert_eq!(saved.marked_not_committed, None);

        // Resume with the hook fixed commits the same phase.
        std::fs::remove_file(repo.join(".git/hooks/pre-commit")).unwrap();
        let (again, home) = running_loop(&repo, Limits::default());
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&again), "the loop goes on to Phase 3");
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "x");
        end_the_test(&again);
    }

    #[test]
    fn a_passing_report_with_failed_tests_is_refused_and_nothing_changes() {
        if !harness_ready("failed tests") {
            return;
        }
        let repo = throwaway_repo("failed-tests");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        let before = std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap();
        let head = git_in(&repo, &["rev-parse", "HEAD"]);
        let mut report = good_report(2);
        report["tests"] = json!({ "ran": true, "passed": false, "summary": "2 failed" });
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(!tick(&ctx));
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(
            entry.line,
            "Phase 2 stopped: its tests ran and failed: 2 failed"
        );
        assert_eq!(git_in(&repo, &["rev-parse", "HEAD"]), head, "no commit");
        assert_eq!(
            git_in(&repo, &["diff", "--cached", "--name-only"]),
            "",
            "nothing staged"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
        assert_eq!(
            std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap(),
            before,
            "the spec is untouched"
        );
    }

    #[test]
    fn a_phase_with_a_task_left_open_is_refused_with_the_specs_counts() {
        if !harness_ready("open task") {
            return;
        }
        let repo = throwaway_repo("open-task");
        let (ctx, home) = running_loop(&repo, Limits::default());
        // The agent ticked one task and reported success all the same.
        let file = repo.join("specs/lunch/phase-2.md");
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, text.replacen("- [ ]", "- [x]", 1)).unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(
            entry.line,
            "Phase 2 stopped: the spec disagrees: 0 blocked, 1 still open"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
    }

    #[test]
    fn a_leftover_suggestion_commits_the_phase_and_is_recorded_as_a_warning() {
        if !harness_ready("leftover suggestion") {
            return;
        }
        let repo = throwaway_repo("leftover-suggestion");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        let mut report = good_report(2);
        report["review"] = json!({
            "ran": true,
            "recheck": true,
            "left": { "critical": 0, "warning": 0, "suggestion": 1 },
            "unfixed": [
                { "level": "suggestion", "title": "Name the timer", "file": "src/x.js" },
                { "level": "suggestion", "title": "Trim the log", "file": "src/y.js" }
            ]
        });
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(tick(&ctx), "the loop goes on to Phase 3");
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        let saved = loop_report::load(&home, &repo, "specs/lunch").unwrap();
        let entry = saved.entries.last().unwrap();
        assert_eq!(entry.result, EntryResult::Passed);
        assert_eq!(
            entry.warnings,
            vec!["2 Suggestions left unfixed".to_string()],
            "the larger of the counter (1) and the list (2)"
        );
        end_the_test(&ctx);
    }

    #[test]
    fn the_approval_line_is_inside_the_phases_commit() {
        if !harness_ready("approval in commit") {
            return;
        }
        let repo = throwaway_repo("approval-commit");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx));
        let shown = git_in(&repo, &["show", "HEAD"]);
        assert!(
            shown.contains("Approved by the Implementation Loop on"),
            "{shown}"
        );
        assert!(shown.contains("specs/lunch/overview.md"), "{shown}");
        assert_eq!(git_in(&repo, &["status", "--porcelain"]), "");
        end_the_test(&ctx);
    }

    #[test]
    fn a_failed_undo_stops_with_the_exact_message_and_the_fact_outlives_the_run() {
        if !harness_ready("failed undo") {
            return;
        }
        let repo = throwaway_repo("failed-undo");
        // The hook edits the phase file while the commit runs, so the loop
        // cannot tell its own text from the person's and must not restore it.
        let hook = repo.join(".git/hooks/pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(
            &hook,
            "#!/bin/sh\necho \"edited\" >> specs/lunch/phase-2.md\necho \"hook says no\" >&2\nexit 1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(
            entry.line,
            "Phase 2 is marked done in phase-2.md but its work is not committed"
        );
        // A re-load of the store, as after an app restart.
        let saved = loop_report::load(&home, &repo, "specs/lunch").unwrap();
        assert_eq!(
            saved.marked_not_committed,
            Some(loop_report::MarkedNotCommitted {
                phase: 2,
                file: "phase-2.md".into()
            })
        );
        // Resume finds the mark has no commit and opens the phase again.
        let status = spec_status(&repo);
        assert_eq!(status["phases"][0]["marker"], "x");
        let reopened = loop_commit::unbacked_marks(&repo, "specs/lunch", &status, &saved, true);
        assert_eq!(reopened, vec![2]);
        loop_commit::reopen(&repo, "specs/lunch", &reopened).unwrap();
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
    }

    /// What a stopped phase leaves behind when the agent left `file` in the
    /// tree: the line, the spec and git as the person would find them.
    fn assert_unsafe_stop(repo: &Path, home: &Path, ctx: &Ctx, file: &str) {
        assert!(!tick(ctx), "the loop is over");
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(home, repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(
            entry.line,
            format!(
                "Phase 2 was not committed: {file} look like secrets or are over 5 MB. Nothing was marked or committed"
            )
        );
        assert_eq!(
            git_in(repo, &["log", "-1", "--format=%s"]),
            "Start the lunch spec",
            "nothing was committed"
        );
        assert_eq!(
            git_in(repo, &["diff", "--cached", "--name-only"]),
            "",
            "nothing stays staged"
        );
        assert_eq!(spec_status(repo)["phases"][0]["marker"], "/");
        let phase = std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap();
        assert!(!phase.contains("Approved by the Implementation Loop"));
        let saved = loop_report::load(home, repo, "specs/lunch").unwrap();
        assert_eq!(saved.marked_not_committed, None);
    }

    #[test]
    fn an_agent_that_leaves_an_env_file_stops_the_phase_before_any_mark() {
        if !harness_ready("env file") {
            return;
        }
        let repo = throwaway_repo("env-file");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join(".env"), "TOKEN=abc").unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert_unsafe_stop(&repo, &home, &ctx, ".env");
    }

    #[test]
    fn an_agent_that_leaves_a_six_megabyte_file_stops_the_phase() {
        if !harness_ready("big file") {
            return;
        }
        let repo = throwaway_repo("big-file");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        let big = std::fs::File::create(repo.join("dump.bin")).unwrap();
        big.set_len(6 * 1024 * 1024).unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert_unsafe_stop(&repo, &home, &ctx, "dump.bin");
    }

    #[test]
    fn many_offending_files_are_named_five_at_a_time_and_all_in_the_evidence() {
        let files: Vec<String> = (1..=7).map(|n| format!("k{n}.pem")).collect();
        let cause = StopCause::UnsafeFiles(files.clone());
        assert_eq!(
            stop_line(&cause, 4, "", false),
            "Phase 4 was not committed: k1.pem, k2.pem, k3.pem, k4.pem, k5.pem and 2 more look like secrets or are over 5 MB. Nothing was marked or committed"
        );
        let mut rec = record("specs/lunch", vec![phase(4)]);
        rec.own_dirty = vec!["mine.txt".into()];
        let md = evidence_markdown(&cause, "line", &rec);
        for file in &files {
            assert!(md.contains(&format!("`{file}`")), "{file} missing: {md}");
        }
        assert!(md.contains("(a key or certificate)"), "{md}");
        assert!(md.contains("## Your own files") && md.contains("`mine.txt`"));
        let big = evidence_markdown(&StopCause::UnsafeFiles(vec!["dump.bin".into()]), "l", &rec);
        assert!(big.contains("`dump.bin` (over 5 MB"), "{big}");
        // The line is never sent as a notification for a stop by the person.
        assert!(stop_message(&cause, &at_phase("specs/lunch", 4, 5), "x").is_some());
    }

    #[test]
    fn an_env_example_is_committed_like_any_other_file() {
        if !harness_ready("env example") {
            return;
        }
        let repo = throwaway_repo("env-example");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join(".env.example"), "TOKEN=").unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx), "the loop goes on to Phase 3");
        let shown = git_in(&repo, &["show", "--name-only", "--format=%s", "HEAD"]);
        assert!(shown.contains(".env.example"), "{shown}");
        end_the_test(&ctx);
    }

    fn add_slow_hook(repo: &Path, seconds: u32) {
        let hook = repo.join(".git/hooks/pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(&hook, format!("#!/bin/sh\nsleep {seconds}\nexit 0\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn a_slow_hook_commits_within_the_commit_limit_and_is_cut_off_past_it() {
        if !harness_ready("commit limit") {
            return;
        }
        // Within the limit: the hook's two seconds do not matter.
        let repo = throwaway_repo("slow-hook");
        add_slow_hook(&repo, 1);
        let limits = Limits {
            commit_limit: Duration::from_secs(30),
            ..Limits::default()
        };
        let (ctx, home) = running_loop(&repo, limits);
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx), "a slow hook still commits");
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        end_the_test(&ctx);

        // Past the limit: the commit is stopped, the mark is taken back.
        let repo = throwaway_repo("slow-hook-cut");
        add_slow_hook(&repo, 20);
        let limits = Limits {
            commit_limit: Duration::from_millis(300),
            ..Limits::default()
        };
        let (ctx, home) = running_loop(&repo, limits);
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        let entry = last_entry_saved(&home, &repo);
        assert!(entry.line.contains("stopped after"), "{}", entry.line);
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
    }

    #[test]
    fn start_refuses_a_detached_head_with_commit_on_or_off() {
        if !harness_ready("detached") {
            return;
        }
        let repo = throwaway_repo("detached");
        git_in(&repo, &["checkout", "-q", "--detach"]);
        for commit in [true, false] {
            let err = prepare_with(
                &repo,
                "specs/lunch",
                LoopSetup {
                    commit,
                    ..prepare_setup()
                },
                &LoopReport::new("specs/lunch", "now"),
                PermissionMode::Bypass,
                true,
                false,
            )
            .expect_err("a detached HEAD is refused");
            assert_eq!(
                err,
                "HEAD is detached. Switch to a branch before starting the loop"
            );
        }
        assert_eq!(loop_tools::git_branch(&repo), Ok(None));
    }

    #[test]
    fn the_confirm_names_main_and_resume_never_skips_it_there() {
        if !harness_ready("trunk") {
            return;
        }
        let repo = throwaway_repo("trunk");
        let report = LoopReport::new("specs/lunch", "now");
        let go = || {
            prepare_with(
                &repo,
                "specs/lunch",
                prepare_setup(),
                &report,
                PermissionMode::Bypass,
                true,
                true,
            )
            .expect("prepare")
        };
        for trunk in ["main", "master"] {
            git_in(&repo, &["checkout", "-q", "-B", trunk]);
            let rec = go();
            assert_eq!(rec.branch.as_deref(), Some(trunk));
            assert!(commits_to_trunk(&rec));
            assert!(
                confirm_text(&rec).contains(&format!(
                    "You are on `{trunk}`: every phase will commit straight to it. Start only if that is what you want."
                )),
                "{}",
                confirm_text(&rec)
            );
        }
        git_in(&repo, &["checkout", "-q", "-b", "feature/lunch"]);
        let rec = go();
        assert!(!commits_to_trunk(&rec));
        assert!(!confirm_text(&rec).contains("You are on"));
    }

    #[test]
    fn start_skips_phases_specs_mjs_calls_done_and_keeps_a_blocked_one() {
        if !harness_ready("checklist states") {
            return;
        }
        let repo = throwaway_repo("checklist-states");
        let spec = repo.join("specs/lunch");
        std::fs::write(
            spec.join("overview.md"),
            "# Lunch - Overview\n\n## Phase Checklist\n\n- [X] [Phase 1: P1](./phase-1.md)\n- [!] [Phase 2: P2](./phase-2.md)\n- [?] [Phase 3: P3](./phase-3.md)\n- [ ] [Phase 4: P4](./phase-4.md)\n",
        )
        .unwrap();
        for n in [1, 4] {
            std::fs::write(
                spec.join(format!("phase-{n}.md")),
                format!("# Phase {n}: P{n}\n\n## Tasks\n\n- [ ] **Task {n}.1:** First\n"),
            )
            .unwrap();
        }
        git_in(&repo, &["add", "-A"]);
        git_in(&repo, &["commit", "-q", "-m", "checklist states"]);
        let rec = prepare_with(
            &repo,
            "specs/lunch",
            prepare_setup(),
            &LoopReport::new("specs/lunch", "now"),
            PermissionMode::Bypass,
            true,
            false,
        )
        .expect("prepare");
        let numbers: Vec<u32> = rec.phases.iter().map(|p| p.n).collect();
        assert_eq!(numbers, vec![2, 4]);
        assert!(phase_prompt(&rec.spec, rec.phases[0].n, &rec.setup).contains(" --phase 2"));
    }

    #[test]
    fn the_stop_screen_leaves_out_what_was_dirty_at_start() {
        if !harness_ready("own dirty") {
            return;
        }
        let repo = throwaway_repo("own-dirty");
        std::fs::write(repo.join("mine.txt"), "mine").unwrap();
        let rec = prepare_with(
            &repo,
            "specs/lunch",
            prepare_setup(),
            &LoopReport::new("specs/lunch", "now"),
            PermissionMode::Bypass,
            true,
            true,
        )
        .expect("a resume takes the dirty tree");
        assert_eq!(rec.own_dirty, vec!["mine.txt"]);
        assert_eq!(
            rec.start_head.as_deref(),
            Some(git_in(&repo, &["rev-parse", "HEAD"]).as_str())
        );
        std::fs::write(repo.join("agent work.txt"), "x").unwrap();
        assert_eq!(
            uncommitted_files(&repo, &rec.own_dirty),
            vec!["agent work.txt"]
        );
    }

    #[test]
    fn the_agents_work_is_what_is_dirty_now_less_what_was_dirty_then() {
        let own = vec!["a.txt".to_string()];
        let now = vec!["a.txt".to_string(), "b.txt".to_string()];
        assert_eq!(agent_work(now, &own), vec!["b.txt"]);
        assert_eq!(agent_work(vec!["c".into()], &[]), vec!["c"]);
        assert!(agent_work(Vec::new(), &own).is_empty());
        assert!(is_trunk("main") && is_trunk("master"));
        assert!(!is_trunk("mainline") && !is_trunk("feature/main"));
    }

    /// The setup the prepare tests use: commit on, notification off.
    fn prepare_setup() -> LoopSetup {
        LoopSetup {
            commit: true,
            ..setup()
        }
    }

    #[test]
    fn start_needs_a_clean_tree_and_resume_takes_the_dirty_one_it_left() {
        if !harness_ready("prepare") {
            return;
        }
        let repo = throwaway_repo("prepare-dirty");
        let report = LoopReport::new("specs/lunch", "now");
        let go = |resuming: bool| {
            prepare_with(
                &repo,
                "specs/lunch",
                prepare_setup(),
                &report,
                PermissionMode::Bypass,
                true,
                resuming,
            )
        };
        let rec = go(false).expect("a clean tree starts");
        assert_eq!(rec.resumed_files, None);
        std::fs::write(repo.join("agent-work.txt"), "x").unwrap();
        let err = go(false).expect_err("a dirty tree refuses a fresh Start");
        assert!(err.contains("clean tree: 1 uncommitted"), "{err}");
        let rec = go(true).expect("Resume takes the dirty tree");
        assert_eq!(rec.resumed_files, Some(1));
        assert!(confirm_text(&rec).contains("1 uncommitted file already in the tree"));
    }

    #[test]
    fn a_phase_with_no_commit_behind_its_mark_is_listed_but_not_written_until_confirmed() {
        if !harness_ready("prepare rebuilt") {
            return;
        }
        let repo = throwaway_repo("prepare-rebuilt");
        // Phase 2 is marked done by the loop, and its commit is gone.
        assert!(loop_tools::specs_mark_done(&repo, "specs/lunch", 2).ok);
        git_in(&repo, &["add", "-A"]);
        git_in(&repo, &["commit", "-q", "-m", "Mark Phase 2 by hand"]);
        let mut report = LoopReport::new("specs/lunch", "now");
        report.entries.push(ReportEntry {
            phase: 2,
            commit: Some("deadbee".into()),
            ..ReportEntry::default()
        });
        let go = |commit: bool| {
            prepare_with(
                &repo,
                "specs/lunch",
                LoopSetup {
                    commit,
                    ..prepare_setup()
                },
                &report,
                PermissionMode::Bypass,
                true,
                false,
            )
            .expect("prepare")
        };
        let rec = go(true);
        assert_eq!(rec.rebuilt, vec![2]);
        assert_eq!(rec.phases.iter().map(|p| p.n).collect::<Vec<_>>(), [2, 3]);
        assert_eq!(
            spec_status(&repo)["phases"][0]["marker"],
            "x",
            "nothing written yet"
        );
        assert_eq!(git_in(&repo, &["status", "--porcelain"]), "");
        assert!(confirm_text(&rec).contains("Phase 2 is marked done but has no commit"));
        reopen_rebuilt(&rec).unwrap();
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
        // With commit off the mark is trusted: only Phase 3 is left.
        assert!(loop_tools::specs_mark_done(&repo, "specs/lunch", 2).ok);
        let rec = go(false);
        assert!(rec.rebuilt.is_empty());
        assert_eq!(rec.phases.iter().map(|p| p.n).collect::<Vec<_>>(), [3]);
    }

    #[test]
    fn a_commit_that_gives_no_reason_still_reads_as_a_sentence() {
        assert_eq!(
            stop_line(&StopCause::Commit, 2, "", false),
            "Phase 2 was not committed: git gave no reason. The work is uncommitted; Continue building tries the commit again"
        );
    }

    #[test]
    fn with_commit_off_the_phase_is_marked_and_nothing_is_committed() {
        if !harness_ready("commit off") {
            return;
        }
        let repo = throwaway_repo("commit-off");
        add_failing_hook(&repo, "never reached");
        let (ctx, home) = running_loop(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().setup.commit = false;
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx));
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Start the lunch spec"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "x");
        let text = std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap();
        assert!(
            text.contains("Approved by the Implementation Loop on"),
            "{text}"
        );
        end_the_test(&ctx);
    }

    #[test]
    fn finish_writes_the_summary_and_empties_the_slot() {
        if !git_ready("finish") {
            return;
        }
        let repo = throwaway_repo("finish");
        let (ctx, _home) = running_loop(&repo, Limits::default());
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            for p in &mut rec.phases {
                p.status = PhaseStatus::Done;
                p.commit = Some("abc1234".into());
            }
            rec.current = 1;
        }
        finish(&ctx);
        assert!(lock(&ctx.slot).is_none());
        let date = chrono::Local::now().format("%Y-%m-%d").to_string();
        let md = std::fs::read_to_string(repo.join(format!("specs/lunch/LOOP-SUMMARY-{date}.md")))
            .expect("the summary file");
        assert!(md.contains("Phases built by this loop: 2."));
    }

    #[test]
    fn stop_after_ends_the_loop_once_the_phase_is_built() {
        if !harness_ready("stop after") {
            return;
        }
        let repo = throwaway_repo("stop-after");
        let (ctx, home) = running_loop(&repo, Limits::default());
        request_stop_after(&ctx.slot, true).unwrap();
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(entry.line, "Stopped after Phase 2, as asked");
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
    }

    #[test]
    fn stop_now_with_no_agent_running_leaves_the_slot_taken_until_the_next_look() {
        if !git_ready("stop now") {
            return;
        }
        let repo = throwaway_repo("stop-now");
        let (ctx, home) = running_loop(&repo, Limits::default());
        request_stop_now(&ctx.slot, Some(&ctx.agent), |_| {}).unwrap();
        // Only the watcher's next look ends the loop (the flag is read first),
        // so the slot stays taken until then.
        assert!(is_running(&ctx.slot));
        assert!(lock(&ctx.slot).as_ref().unwrap().stop_now);
        assert!(!tick(&ctx));
        assert!(lock(&ctx.slot).is_none());
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(
            entry.line,
            "Stopped during Phase 2. This phase's changes stay uncommitted."
        );
    }

    #[test]
    fn the_watcher_thread_runs_on_its_limits_and_ends_the_loop_when_stopped() {
        if !git_ready("watcher") {
            return;
        }
        let repo = throwaway_repo("watcher");
        let limits = Limits {
            watch_every: Duration::from_millis(10),
            ..Limits::default()
        };
        let (ctx, _home) = running_loop(&repo, limits);
        request_stop_now(&ctx.slot, Some(&ctx.agent), |_| {}).unwrap();
        let watcher = ctx.clone();
        thread::spawn(move || watch(watcher));
        wait_until("the watcher to end the loop", || !is_running(&ctx.slot));
    }

    // ------------------------------------ the watcher and the stop promises

    /// Wait until the fake agent has printed its ready line `count` times.
    fn fake_agent_ready(seen: &Arc<Mutex<String>>, count: usize) {
        wait_until("the fake agent ready", || {
            lock(seen).matches("FAKE-AGENT ready").count() >= count
        });
    }

    /// Wait until the loop's report holds an entry (the stop was written).
    fn wait_for_entry(home: &Path, repo: &Path) {
        wait_until("the stop to be reported", || {
            loop_report::load(home, repo, "specs/lunch").is_some_and(|r| !r.entries.is_empty())
        });
    }

    #[test]
    fn a_panic_in_the_watcher_stops_the_loop_and_the_agent_and_a_new_loop_can_start() {
        if !harness_ready("watcher panic") {
            return;
        }
        let repo = throwaway_repo("watcher-panic");
        let limits = Limits {
            watch_every: Duration::from_millis(10),
            ..Limits::default()
        };
        let (ctx, home, seen) = running_loop_seen(&repo, limits);
        start_phase(&ctx, 0).expect("start the fake agent");
        fake_agent_ready(&seen, 1);
        let watcher = ctx.clone();
        thread::spawn(move || {
            watch_with(watcher, |c| {
                // A panic inside the lock poisons it, the worst case for the stop.
                let _held = c.slot.lock().unwrap();
                panic!("boom inside the lock");
            })
        });
        wait_for_entry(&home, &repo);
        assert!(!is_running(&ctx.slot), "the slot is cleared");
        assert!(ctx.slot.is_poisoned(), "the lock really was poisoned");
        wait_until("the agent to end", || {
            matches!(ctx.agent.snapshot().state, AgentState::Idle)
        });
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert_eq!(
            entry.line,
            "The loop's watcher failed: boom inside the lock. Nothing more was committed; Continue building starts again"
        );
        // A new loop can take the slot.
        *lock(&ctx.slot) = Some(record("specs/lunch", vec![phase(2), phase(3)]));
        assert!(is_running(&ctx.slot));
        abandon(&ctx.slot);
    }

    #[test]
    fn a_watcher_that_returns_false_just_ends() {
        if !git_ready("watcher ends") {
            return;
        }
        let repo = throwaway_repo("watcher-ends");
        let limits = Limits {
            watch_every: Duration::from_millis(5),
            ..Limits::default()
        };
        let (ctx, _home) = running_loop(&repo, limits);
        let mut looks = 0;
        watch_with(ctx.clone(), |_| {
            looks += 1;
            looks < 3
        });
        assert_eq!(looks, 3);
        assert!(is_running(&ctx.slot), "no stop: the step ended the watch");
        end_the_test(&ctx);
    }

    #[test]
    fn an_unreadable_session_counts_as_silence_and_a_good_read_clears_the_count() {
        if !harness_ready("unreadable session") {
            return;
        }
        let repo = throwaway_repo("unreadable");
        let (ctx, home) = running_loop(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().setup.retry_once = false;
        std::fs::write(home.join("sessions/s1/state.json"), "not json at all").unwrap();
        assert!(tick(&ctx), "recent activity: still waiting");
        assert!(tick(&ctx));
        assert_eq!(lock(&ctx.slot).as_ref().unwrap().read_failures, 2);
        // A good read puts the count back to zero.
        write_session(&home, json!({}));
        assert!(tick(&ctx));
        assert_eq!(lock(&ctx.slot).as_ref().unwrap().read_failures, 0);
        // Unreadable again, and quiet for two hours: the loop ends as silent.
        std::fs::write(home.join("sessions/s1/state.json"), "{").unwrap();
        lock(&ctx.slot).as_mut().unwrap().last_activity =
            SystemTime::now() - Duration::from_secs(2 * 60 * 60);
        assert!(!tick(&ctx), "silence ends the loop");
        assert!(!is_running(&ctx.slot));
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert!(
            entry
                .line
                .starts_with("Phase 2 stopped: the agent went silent for"),
            "{}",
            entry.line
        );
    }

    #[test]
    fn a_question_holds_the_loop_until_it_is_answered_and_then_silence_counts() {
        if !harness_ready("answered question") {
            return;
        }
        let repo = throwaway_repo("answered-question");
        let (ctx, home) = running_loop(&repo, Limits::default());
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            rec.setup.retry_once = false;
            rec.setup.on_question = OnQuestion::Pause;
        }
        let long_quiet = || {
            lock(&ctx.slot).as_mut().unwrap().last_activity =
                SystemTime::now() - Duration::from_secs(2 * 60 * 60);
        };
        let waiting = || lock(&ctx.slot).as_ref().unwrap().waiting;
        let question = json!({ "id": "q1", "kind": "text", "status": "open", "title": "Which" });
        write_session(
            &home,
            json!({ "phase": "collecting", "items": [question], "agent": { "status": "waiting" } }),
        );
        long_quiet();
        assert!(tick(&ctx), "the person may take all night");
        assert!(waiting());
        // Answered, and nobody there to collect it.
        let mut answered = question.clone();
        answered["submitted"] = json!({ "at": "2026-12-12T10:00:00.000Z", "text": "that one" });
        write_session(
            &home,
            json!({ "phase": "submitted", "items": [answered], "agent": { "status": "waiting" } }),
        );
        assert!(tick(&ctx), "the clock starts at the answer, not before it");
        assert!(!waiting(), "the banner stops asking for an answer it has");
        long_quiet();
        assert!(!tick(&ctx), "silence ends the loop");
        assert!(!is_running(&ctx.slot));
        let entry = last_entry_saved(&home, &repo);
        assert!(entry.line.contains("went silent for"), "{}", entry.line);
    }

    #[test]
    fn a_state_file_that_stays_locked_or_a_directory_still_ends_in_a_silence_stop() {
        if !harness_ready("locked session") {
            return;
        }
        let repo = throwaway_repo("locked-session");
        let (ctx, home) = running_loop(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().setup.retry_once = false;
        // A directory where the file belongs: Windows reads that as a locked
        // file (Busy), other systems as unreadable; both must end the same way.
        let state = home.join("sessions/s1/state.json");
        std::fs::remove_file(&state).unwrap();
        std::fs::create_dir(&state).unwrap();
        assert!(tick(&ctx), "recent activity: still waiting");
        lock(&ctx.slot).as_mut().unwrap().last_activity =
            SystemTime::now() - Duration::from_secs(2 * 60 * 60);
        assert!(!tick(&ctx), "silence ends the loop");
        assert!(!is_running(&ctx.slot));
        let entry = last_entry_saved(&home, &repo);
        assert!(entry.line.contains("went silent for"), "{}", entry.line);
    }

    #[test]
    fn stop_now_tells_the_strip_while_the_slot_is_held() {
        let slot: LoopSlot = Arc::new(Mutex::new(Some(record(
            "specs/x",
            vec![phase(2), phase(3)],
        ))));
        let mut told = Vec::new();
        let event = request_stop_now(&slot, None, |event| {
            assert!(
                slot.try_lock().is_err(),
                "the slot is held while it is told"
            );
            told.push(event.clone());
        })
        .unwrap();
        assert_eq!(told, vec![event]);
        assert!(told[0].stopping);
        let none: LoopSlot = Arc::new(Mutex::new(None));
        let mut called = false;
        assert!(request_stop_now(&none, None, |_| called = true).is_err());
        assert!(!called, "no loop, nothing to tell");
    }

    #[test]
    fn the_silence_evidence_says_when_the_session_could_not_be_read() {
        let mut rec = record("specs/x", vec![phase(2)]);
        let line = stop_line(&StopCause::Silence, 2, "20", false);
        let plain = evidence_markdown(&StopCause::Silence, &line, &rec);
        assert!(!plain.contains("could not be read"));
        rec.read_failures = 3;
        let md = evidence_markdown(&StopCause::Silence, &line, &rec);
        assert!(md.contains("The session could not be read during that time"));
    }

    #[test]
    fn a_report_written_just_before_the_agent_exits_is_handled_not_retried() {
        if !harness_ready("report before exit") {
            return;
        }
        let repo = throwaway_repo("report-before-exit");
        let (ctx, home, seen) = running_loop_seen(&repo, Limits::default());
        start_phase(&ctx, 0).expect("start the fake agent");
        fake_agent_ready(&seen, 1);
        // The look found no report; then the agent wrote it and exited.
        let snap = take_snapshot(&ctx).unwrap();
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        ctx.agent.input(b"EXIT 0\r").unwrap();
        wait_until("the agent ended", || {
            matches!(ctx.agent.snapshot().state, AgentState::Ended { .. })
        });
        assert_eq!(crash_or_outcome(&ctx, &snap, "s1"), Some(true));
        {
            let guard = lock(&ctx.slot);
            let rec = guard.as_ref().unwrap();
            assert_eq!(rec.phases[0].status, PhaseStatus::Done);
            assert_eq!(rec.phases[0].retries, 0, "not retried");
            assert_eq!(rec.retries_used, 0);
            assert_eq!(rec.current, 1, "the next phase began");
        }
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        end_the_test(&ctx);
    }

    #[test]
    fn an_ended_agent_with_no_report_is_a_crash_and_one_that_has_not_ended_is_no_crash() {
        if !harness_ready("crash or outcome") {
            return;
        }
        let repo = throwaway_repo("crash-or-outcome");
        let (ctx, home, seen) = running_loop_seen(&repo, Limits::default());
        lock(&ctx.slot).as_mut().unwrap().setup.retry_once = false;
        start_phase(&ctx, 0).expect("start the fake agent");
        fake_agent_ready(&seen, 1);
        let snap = take_snapshot(&ctx).unwrap();
        assert_eq!(crash_or_outcome(&ctx, &snap, "s1"), None, "still running");
        ctx.agent.input(b"EXIT 3\r").unwrap();
        wait_until("the agent ended", || {
            matches!(ctx.agent.snapshot().state, AgentState::Ended { .. })
        });
        assert_eq!(crash_or_outcome(&ctx, &snap, "s1"), Some(false));
        assert!(!is_running(&ctx.slot));
        assert!(last_entry_saved(&home, &repo).line.contains("crashed"));
    }

    #[test]
    fn a_file_dated_in_the_future_never_holds_the_last_sign_of_work_ahead_of_the_clock() {
        let dir = std::env::temp_dir().join(format!("plan2code-clamp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("future.txt");
        std::fs::write(&file, "x").unwrap();
        let future = SystemTime::now() + Duration::from_secs(24 * 60 * 60);
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(future)
            .unwrap();
        let seen = modified(&file).expect("a time");
        assert!(seen <= SystemTime::now(), "clamped to now");
        assert!(clamp_to_now(future) <= SystemTime::now());
        let past = SystemTime::now() - Duration::from_secs(60);
        assert_eq!(clamp_to_now(past), past, "an older time is left alone");
        // Silence fires on a clamped time once the limit has passed.
        let setup = setup();
        let quiet = SystemTime::now() - Duration::from_secs(61 * 60);
        assert!(silence_expired(
            SystemTime::now(),
            quiet,
            &setup,
            None,
            false
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stop_now_sets_the_flag_with_or_without_an_agent_and_tells_the_strip() {
        let slot: LoopSlot = Arc::new(Mutex::new(Some(record(
            "specs/x",
            vec![phase(2), phase(3)],
        ))));
        let before = current_event(&slot).unwrap();
        assert!(!before.stopping);
        assert!(before.can_stop_after, "not the last phase");
        let event = request_stop_now(&slot, None, |_| {}).expect("no agent is not an error");
        assert!(event.stopping);
        assert!(lock(&slot).as_ref().unwrap().stop_now);
        let ended = LoopStateEvent::ended();
        assert!(!ended.stopping && !ended.can_stop_after);
    }

    #[test]
    fn stop_after_toggles_and_is_refused_on_the_last_phase() {
        let slot: LoopSlot = Arc::new(Mutex::new(Some(record(
            "specs/x",
            vec![phase(2), phase(3)],
        ))));
        assert!(request_stop_after(&slot, true).unwrap().stop_after_phase);
        assert!(!request_stop_after(&slot, false).unwrap().stop_after_phase);
        assert!(!lock(&slot).as_ref().unwrap().stop_after_phase);
        lock(&slot).as_mut().unwrap().current = 1;
        let event = current_event(&slot).unwrap();
        assert!(
            !event.can_stop_after,
            "the last phase has nothing to stop after"
        );
        assert_eq!(
            request_stop_after(&slot, true),
            Err("This is the last phase".to_string())
        );
        assert!(!lock(&slot).as_ref().unwrap().stop_after_phase);
        assert!(
            request_stop_after(&slot, false).is_ok(),
            "off is always allowed"
        );
    }

    #[test]
    fn stop_after_on_then_off_carries_on_to_the_next_phase() {
        if !harness_ready("stop after toggle") {
            return;
        }
        let repo = throwaway_repo("stop-after-toggle");
        let (ctx, home) = running_loop(&repo, Limits::default());
        request_stop_after(&ctx.slot, true).unwrap();
        request_stop_after(&ctx.slot, false).unwrap();
        finish_phase_tasks(&repo, 2);
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx), "the loop goes on to Phase 3");
        {
            let guard = lock(&ctx.slot);
            let rec = guard.as_ref().unwrap();
            assert_eq!(rec.current, 1);
            assert_eq!(rec.phases[0].status, PhaseStatus::Done);
        }
        end_the_test(&ctx);
    }

    #[test]
    fn stop_now_before_the_commit_commits_nothing_retries_nothing_and_marks_nothing() {
        if !harness_ready("stop now before commit") {
            return;
        }
        let repo = throwaway_repo("stop-now-before");
        let (ctx, home) = running_loop(&repo, Limits::default());
        finish_phase_tasks(&repo, 2);
        // The look began before Stop now was pressed.
        let snap = take_snapshot(&ctx).unwrap();
        request_stop_now(&ctx.slot, Some(&ctx.agent), |_| {}).unwrap();
        assert!(!handle_outcome(&ctx, &snap, &good_report(2)));
        assert!(!is_running(&ctx.slot));
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Start the lunch spec",
            "nothing was committed"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/", "not marked");
        assert_eq!(git_in(&repo, &["diff", "--cached", "--name-only"]), "");
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(
            entry.line,
            "Stopped during Phase 2. This phase's changes stay uncommitted."
        );
    }

    #[test]
    fn stop_now_after_the_agent_ended_is_not_a_crash_and_starts_no_retry() {
        if !harness_ready("stop now not a crash") {
            return;
        }
        let repo = throwaway_repo("stop-now-crash");
        let (ctx, home, seen) = running_loop_seen(&repo, Limits::default());
        {
            let mut guard = lock(&ctx.slot);
            guard.as_mut().unwrap().setup.retry_once = true;
        }
        start_phase(&ctx, 0).expect("start the fake agent");
        fake_agent_ready(&seen, 1);
        let snap = take_snapshot(&ctx).unwrap();
        request_stop_now(&ctx.slot, Some(&ctx.agent), |_| {}).unwrap();
        // The look that began earlier meets the ended agent.
        assert!(!fail(&ctx, &snap, StopCause::Crash, "exit code 1".into()));
        assert!(!is_running(&ctx.slot));
        assert!(
            matches!(ctx.agent.snapshot().state, AgentState::Idle),
            "the agent is ended and no retry started another"
        );
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert!(
            entry.line.starts_with("Stopped during Phase 2"),
            "{}",
            entry.line
        );
        assert_eq!(entry.retries, 0);
    }

    /// A pre-commit hook that says it has begun, then takes `seconds`.
    fn add_marking_slow_hook(repo: &Path, seconds: u32) {
        let hook = repo.join(".git/hooks/pre-commit");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(
            &hook,
            format!("#!/bin/sh\necho begun > .git/hook-begun\nsleep {seconds}\nexit 0\n"),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// Press Stop now once the commit's hook has begun, and return how the
    /// phase's look went (whether the loop would go on).
    fn stop_now_during_the_commit(repo: &Path, ctx: &Ctx, phase: u32) -> bool {
        add_marking_slow_hook(repo, 2);
        finish_phase_tasks(repo, phase);
        let snap = take_snapshot(ctx).unwrap();
        let (worker, report) = (ctx.clone(), good_report(phase));
        let handle = thread::spawn(move || handle_outcome(&worker, &snap, &report));
        wait_until("the commit's hook to begin", || {
            repo.join(".git/hook-begun").exists()
        });
        request_stop_now(&ctx.slot, Some(&ctx.agent), |_| {}).unwrap();
        handle.join().expect("the look did not panic")
    }

    #[test]
    fn stop_now_while_a_slow_hook_runs_finishes_the_commit_and_nothing_follows() {
        if !harness_ready("stop now during commit") {
            return;
        }
        let repo = throwaway_repo("stop-now-during");
        let limits = Limits {
            commit_limit: Duration::from_secs(60),
            ..Limits::default()
        };
        let (ctx, home) = running_loop(&repo, limits);
        assert!(!stop_now_during_the_commit(&repo, &ctx, 2));
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver",
            "the begun commit finished"
        );
        assert_eq!(spec_status(&repo)["phases"][0]["marker"], "x");
        assert!(!is_running(&ctx.slot));
        assert!(
            matches!(ctx.agent.snapshot().state, AgentState::Idle),
            "no next phase's agent"
        );
        let report = loop_report::load(&home, &repo, "specs/lunch").unwrap();
        let passed = report
            .entries
            .iter()
            .find(|e| e.result == EntryResult::Passed);
        assert!(
            passed.is_some_and(|e| e.commit.is_some()),
            "recorded as done"
        );
        assert_eq!(
            last_entry_saved(&home, &repo).line,
            "Stopped after Phase 2 was committed, as asked"
        );
    }

    #[test]
    fn stop_now_on_the_last_phase_never_finishes_the_loop_or_runs_finalize() {
        if !harness_ready("stop now last phase") {
            return;
        }
        let repo = throwaway_repo("stop-now-last");
        let limits = Limits {
            commit_limit: Duration::from_secs(60),
            ..Limits::default()
        };
        let (ctx, home) = running_loop(&repo, limits);
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            rec.setup.after_last = AfterLast::RunFinalize;
            rec.phases[0].status = PhaseStatus::Done;
            rec.phases[0].commit = Some("abc1234".into());
            rec.current = 1;
            rec.phases[1].status = PhaseStatus::Running;
        }
        assert!(!stop_now_during_the_commit(&repo, &ctx, 3));
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        let date = chrono::Local::now().format("%Y-%m-%d").to_string();
        assert!(
            !repo
                .join(format!("specs/lunch/LOOP-SUMMARY-{date}.md"))
                .exists(),
            "finish never ran"
        );
        assert!(
            matches!(ctx.agent.snapshot().state, AgentState::Idle),
            "no Finalize agent"
        );
        assert_eq!(
            last_entry_saved(&home, &repo).line,
            "Stopped after Phase 3 was committed, as asked"
        );
    }

    #[test]
    fn finish_skips_finalize_when_stop_now_was_pressed() {
        if !harness_ready("finish skips finalize") {
            return;
        }
        let repo = throwaway_repo("finish-skips");
        let (ctx, _home) = running_loop(&repo, Limits::default());
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            rec.setup.after_last = AfterLast::RunFinalize;
            for p in &mut rec.phases {
                p.status = PhaseStatus::Done;
                p.commit = Some("abc1234".into());
            }
            rec.current = 1;
            rec.stop_now = true;
        }
        finish(&ctx);
        assert!(!is_running(&ctx.slot));
        assert!(
            matches!(ctx.agent.snapshot().state, AgentState::Idle),
            "Finalize was not started"
        );
    }

    #[test]
    fn a_stale_stop_never_ends_a_newer_loops_agent() {
        if !harness_ready("stale stop") {
            return;
        }
        let repo = throwaway_repo("stale-stop");
        let (ctx, _home, seen) = running_loop_seen(&repo, Limits::default());
        start_phase(&ctx, 0).expect("start the fake agent");
        fake_agent_ready(&seen, 1);
        // Another loop took the slot; this one's watcher is stale.
        let newer = record("specs/lunch", vec![phase(2), phase(3)]);
        let newer_id = newer.run_id;
        *lock(&ctx.slot) = Some(newer);
        stop_loop(&ctx, StopCause::Crash, "stale".into(), &["resume", "fix"]);
        assert!(
            matches!(ctx.agent.snapshot().state, AgentState::Running),
            "the agent was left alone"
        );
        assert_eq!(lock(&ctx.slot).as_ref().unwrap().run_id, newer_id);
        end_the_test(&ctx);
    }

    #[test]
    fn the_watcher_failed_stop_has_its_line_and_is_never_retried() {
        let cause = StopCause::WatcherFailed("index out of bounds".into());
        assert_eq!(
            stop_line(&cause, 3, "", false),
            "The loop's watcher failed: index out of bounds. Nothing more was committed; Continue building starts again"
        );
        assert!(!should_retry(&cause, &setup(), 0));
        let line = stop_line(&cause, 3, "", false);
        assert!(stop_message(&cause, &at_phase("specs/lunch", 3, 3), &line)
            .unwrap()
            .contains("watcher failed"));
        let rec = record("specs/x", vec![phase(3)]);
        assert!(evidence_markdown(&cause, &line, &rec).contains("watcher stopped working"));
        let long = StopCause::WatcherFailed("x".repeat(500));
        assert!(
            stop_line(&long, 1, "", false).len() < 200,
            "trimmed to a line"
        );
    }

    const QUIET: Duration = Duration::from_millis(300);
    const CALL_WAIT: Duration = Duration::from_secs(10);

    #[test]
    fn a_report_outlasts_a_stop_and_a_resume_and_lands_in_the_project_when_built() {
        let (ctx, _calls) = notifying_loop("report");
        let (home, project) = {
            let guard = lock(&ctx.slot);
            let rec = guard.as_ref().unwrap();
            (ctx.home.clone(), rec.project.clone())
        };
        std::fs::write(
            project.join("specs/lunch/phase-2.md"),
            "- [?] **Task 2.1:** Pick\n  - Assumed: SQLite\n",
        )
        .unwrap();
        for old in std::fs::read_dir(project.join("specs/lunch")).unwrap() {
            let old = old.unwrap();
            if old
                .file_name()
                .to_string_lossy()
                .starts_with("LOOP-SUMMARY")
            {
                std::fs::remove_file(old.path()).unwrap();
            }
        }
        // The first run: the phase reports a skip, then the quick check stops it.
        {
            let mut guard = lock(&ctx.slot);
            let rec = guard.as_mut().unwrap();
            let mut outcome = passed();
            outcome.review.as_mut().unwrap().triage = Some(Triage {
                ran: true,
                skipped: vec![Finding {
                    level: FixLevel::Warning,
                    title: "Rename the helper".into(),
                    file: "src/y.js".into(),
                    reason: Some("Outside this phase".into()),
                }],
            });
            outcome.decisions = vec!["Kept the old route".into()];
            rec.last_outcome = Some(outcome);
        }
        stop_loop(
            &ctx,
            StopCause::QuickCheck,
            "Phase 2 stopped: the quick check failed".into(),
            &["resume"],
        );
        assert!(lock(&ctx.slot).is_none());
        let saved = loop_report::load(&home, &project, "specs/lunch").unwrap();
        assert_eq!(saved.entries.len(), 1);
        assert_eq!(saved.entries[0].result, EntryResult::Stopped);
        assert_eq!(saved.entries[0].skipped[0].title, "Rename the helper");
        assert_eq!(saved.entries[0].assumed[0].note, "SQLite");
        assert_eq!(saved.entries[0].decisions, vec!["Kept the old route"]);

        // Resume: a new run holding only what is left, on the same report.
        let mut rec = RunningRecord::new(
            project.clone(),
            "specs/lunch".into(),
            setup(),
            vec![phase(3)],
        );
        rec.report = saved;
        rec.report.entries.push(ReportEntry {
            at: "t".into(),
            phase: 2,
            name: "P2".into(),
            commit: Some("abc1234".into()),
            fixed: vec![finding(FixLevel::Critical)],
            reported: true,
            review_ran: true,
            ..ReportEntry::default()
        });
        rec.report.entries.push(ReportEntry {
            at: "t".into(),
            phase: 3,
            name: "P3".into(),
            commit: Some("def5678".into()),
            reported: true,
            ..ReportEntry::default()
        });
        let run_id = rec.run_id;
        let rows = phase_rows(&rec);
        assert_eq!(
            rows.as_array().unwrap().len(),
            2,
            "the phase from before the Resume stays"
        );
        assert_eq!(rows[0]["commit"], "abc1234");
        assert_eq!(rows[0]["fixed"], 1);
        loop_report::save(&home, &project, &rec.report).unwrap();
        let resumed = Ctx {
            slot: Arc::new(Mutex::new(Some(rec))),
            agent: Arc::clone(&ctx.agent),
            console_dir: PathBuf::from("."),
            home: home.clone(),
            launch: ctx.launch.clone(),
            run_id,
            hooks: Arc::clone(&ctx.hooks),
            limits: ctx.limits,
        };
        finish(&resumed);
        let date = chrono::Local::now().format("%Y-%m-%d").to_string();
        let md =
            std::fs::read_to_string(project.join(format!("specs/lunch/LOOP-SUMMARY-{date}.md")))
                .unwrap();
        assert!(md.contains("Rename the helper"), "from before the Resume");
        assert!(md.contains("Outside this phase"));
        assert!(md.contains("Phases built by this loop: 2."));
        assert_eq!(
            loop_report::load(&home, &project, "specs/lunch"),
            None,
            "the project holds it now"
        );
    }

    #[test]
    fn a_second_report_the_same_day_gets_its_own_name() {
        let taken = |name: &str| {
            name == "LOOP-SUMMARY-2026-11-01.md" || name == "LOOP-SUMMARY-2026-11-01-2.md"
        };
        assert_eq!(
            unused_summary_name("2026-11-02", taken),
            "LOOP-SUMMARY-2026-11-02.md"
        );
        assert_eq!(
            unused_summary_name("2026-11-01", taken),
            "LOOP-SUMMARY-2026-11-01-3.md"
        );
    }

    #[test]
    fn send_a_test_confirms_the_saved_address_and_says_how_it_went() {
        let mut s = setup();
        assert_eq!(
            notify_test_confirm(&s).unwrap_err(),
            "Fill in the address first"
        );
        s.notify_url = "not an address".into();
        assert!(notify_test_confirm(&s).unwrap_err().contains("not valid"));

        let (url, calls) = listening_address();
        s.notify_url = url.clone();
        s.notify_param = "msg".into();
        assert!(notify_test_confirm(&s).unwrap().contains(&url));
        send_notify_test(&s).unwrap();
        let call = calls.recv_timeout(CALL_WAIT).unwrap();
        assert!(call.contains("Plan2Code%20test"), "{call}");

        // A port nothing listens on: the reason, and never the address.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        s.notify_url = format!("http://127.0.0.1:{port}/secret");
        let err = send_notify_test(&s).unwrap_err();
        assert!(err.starts_with("The test was not sent: "), "{err}");
        assert!(!err.contains("secret"), "{err}");
    }

    #[test]
    fn a_finished_loop_calls_the_web_address_with_the_message() {
        let (ctx, calls) = notifying_loop("finish");
        finish(&ctx);
        let call = calls.recv_timeout(CALL_WAIT).unwrap();
        assert!(
            call.starts_with("GET /hook?msg=Plan2Code%20loop%20complete%20on%20"),
            "{call}"
        );
        // The project's folder comes first, then the spec, then the time taken.
        assert!(
            call.ends_with(
                "%20%2F%20lunch%3A%20all%202%20phases%20built.%20Elapsed%3A%20under%201m. HTTP/1.1"
            ),
            "{call}"
        );
    }

    #[test]
    fn a_stopped_loop_calls_with_its_reason_unless_the_person_stopped_it() {
        let (ctx, calls) = notifying_loop("stop");
        stop_loop(
            &ctx,
            StopCause::QuickCheck,
            "Phase 2 stopped: the quick check failed".into(),
            &["resume"],
        );
        let call = calls.recv_timeout(CALL_WAIT).unwrap();
        assert!(call.contains("loop%20stopped%20on%20"), "{call}");
        assert!(
            call.contains("%20%2F%20lunch%20at%20Phase%202%20of%203"),
            "{call}"
        );
        assert!(call.contains("the%20quick%20check%20failed"), "{call}");

        let (ctx, calls) = notifying_loop("question");
        stop_loop(&ctx, StopCause::Question, "x".into(), &["resume"]);
        let call = calls.recv_timeout(CALL_WAIT).unwrap();
        assert!(call.contains("has%20a%20question%20for%20you"), "{call}");

        let (ctx, calls) = notifying_loop("person");
        stop_loop(&ctx, StopCause::StoppedByPerson, "x".into(), &["resume"]);
        assert!(calls.recv_timeout(QUIET).is_err(), "the person is there");
    }

    #[test]
    fn a_question_holding_the_loop_calls_once_per_hold() {
        let (ctx, calls) = notifying_loop("hold");
        observe(&ctx, None, true);
        let call = calls.recv_timeout(CALL_WAIT).unwrap();
        assert!(call.contains("is%20waiting%20on%20"), "{call}");
        assert!(
            call.contains("%20%2F%20lunch%3A%20Phase%202%20of%203"),
            "{call}"
        );
        // Still the same question: no second call. Answered, then a new one: another.
        observe(&ctx, None, true);
        assert!(calls.recv_timeout(QUIET).is_err());
        observe(&ctx, None, false);
        observe(&ctx, None, true);
        assert!(calls.recv_timeout(CALL_WAIT).is_ok());
    }

    #[test]
    fn a_call_that_fails_keeps_the_loop_going_and_is_remembered() {
        let (ctx, _calls) = notifying_loop("fail");
        // A port nothing listens on.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        lock(&ctx.slot).as_mut().unwrap().setup.notify_url =
            format!("http://127.0.0.1:{port}/secret");
        observe(&ctx, None, true);
        let start = Instant::now();
        let failure = loop {
            let seen = lock(&ctx.slot).as_ref().unwrap().notify_failure.clone();
            if let Some(failure) = seen {
                break failure;
            }
            assert!(start.elapsed() < CALL_WAIT, "the failure never came back");
            thread::sleep(Duration::from_millis(20));
        };
        assert!(!failure.contains("secret"), "{failure}");
        assert!(lock(&ctx.slot).as_ref().unwrap().waiting);
    }

    #[test]
    fn stop_after_this_phase_is_remembered_and_stop_now_ends_the_agent() {
        let slot: LoopSlot = Arc::new(Mutex::new(None));
        assert!(request_stop_after(&slot, true).is_err());
        let agent = AgentManager::new(PathBuf::from("."), Arc::new(|_| {}));
        assert!(request_stop_now(&slot, Some(&agent), |_| {}).is_err());
        *lock(&slot) = Some(record("specs/x", vec![phase(2), phase(3)]));
        let event = request_stop_after(&slot, true).unwrap();
        assert!(event.stop_after_phase);
        assert!(lock(&slot).as_ref().unwrap().stop_after_phase);
        request_stop_now(&slot, Some(&agent), |_| {}).unwrap();
        assert!(lock(&slot).as_ref().unwrap().stop_now);
        assert!(is_running(&slot));
        abandon(&slot);
        assert!(!is_running(&slot));
        assert!(current_event(&slot).is_none());
    }

    #[test]
    fn the_quit_check_lists_only_committed_phases() {
        let slot: LoopSlot = Arc::new(Mutex::new(None));
        assert!(quit_facts(&slot).is_none());
        let mut done = phase(1);
        done.status = PhaseStatus::Done;
        done.commit = Some("abc1234".into());
        let mut uncommitted = phase(2);
        uncommitted.status = PhaseStatus::Done;
        let mut rec = record("specs/x", vec![done, uncommitted, phase(3), phase(4)]);
        rec.current = 2;
        *lock(&slot) = Some(rec);
        assert_eq!(quit_facts(&slot), Some((3, 4, vec![1])));
    }

    #[test]
    fn fix_and_finalize_start_ordinary_sessions() {
        assert_eq!(
            fix_prompt("specs/x"),
            "/plan2code-3-implement specs/x/overview.md --web"
        );
        assert!(!fix_prompt("specs/x").contains("--loop"));
        assert_eq!(
            finalize_prompt("specs/x"),
            "/plan2code-4-finalize specs/x/overview.md --web"
        );
    }

    #[test]
    fn the_ask_prompt_names_the_spec_and_changes_nothing() {
        let prompt = ask_prompt("specs/x");
        assert!(prompt.contains("specs/x"), "{prompt}");
        assert!(prompt.contains("--web"), "{prompt}");
        assert!(!prompt.contains("--loop"), "{prompt}");
        assert!(!prompt.contains("--phase"), "{prompt}");
        assert!(prompt.to_lowercase().contains("change nothing"), "{prompt}");
        assert!(!prompt.contains('\u{2014}'), "{prompt}");
        // The open must not name a workflow or a spec: a hop wipes the stopped screen.
        assert!(prompt.contains("neither --workflow nor --spec"), "{prompt}");
        assert!(!prompt.contains("--workflow implement"), "{prompt}");
    }

    #[test]
    fn a_soft_stop_recommends_continue_building_and_a_hard_stop_recommends_fixing_together() {
        let both = ["resume", "fix"];
        for soft in [
            StopCause::Crash,
            StopCause::Silence,
            StopCause::NoSession,
            StopCause::StoppedByPerson,
            StopCause::WatcherFailed("x".into()),
        ] {
            assert_eq!(
                stop_recommend(&soft, &both).as_deref(),
                Some("resume"),
                "{soft:?}"
            );
        }
        for hard in [
            StopCause::Refused("1 test failed".into()),
            StopCause::QuickCheck,
            StopCause::Commit,
            StopCause::MarkedNotCommitted("phase-2.md".into()),
            StopCause::UnsafeFiles(vec![".env".into()]),
            StopCause::Question,
        ] {
            assert_eq!(
                stop_recommend(&hard, &both).as_deref(),
                Some("fix"),
                "{hard:?}"
            );
        }
        // Only an offered button is ever recommended.
        assert_eq!(
            stop_recommend(&StopCause::Question, &["resume"]).as_deref(),
            Some("resume")
        );
        assert_eq!(
            stop_recommend(&StopCause::StoppedByPerson, &["finalize"]).as_deref(),
            Some("finalize")
        );
        assert_eq!(stop_recommend(&StopCause::Crash, &[]), None);
    }

    #[test]
    fn continue_building_starts_on_the_stopped_phase_or_the_one_after_a_built_phase() {
        // A run over Phases 2 to 5, stopped in Phase 3: never the last phase.
        assert_eq!(continue_phase(&[2, 3, 4, 5], 1, false), 3);
        // Phase 3 built, then stopped as asked: the next phase is where it goes on.
        assert_eq!(continue_phase(&[2, 3, 4, 5], 1, true), 4);
        // The last phase built: nothing after it, so the phase itself.
        assert_eq!(continue_phase(&[2, 3, 4, 5], 3, true), 5);
    }

    #[test]
    fn the_stop_reason_is_one_short_sentence_naming_the_phase() {
        let causes = [
            StopCause::Crash,
            StopCause::Silence,
            StopCause::NoSession,
            StopCause::StoppedByPerson,
            StopCause::WatcherFailed("a very long panic text ".repeat(20)),
            StopCause::Refused("a very long reason ".repeat(20)),
            StopCause::QuickCheck,
            StopCause::Commit,
            StopCause::MarkedNotCommitted("specs/x/phase-3.md".into()),
            StopCause::UnsafeFiles(vec![".env".into()]),
            StopCause::Question,
        ];
        for cause in &causes {
            let reason = stop_reason(cause, 3, false);
            assert!(reason.contains("Phase 3"), "{reason}");
            assert!(reason.chars().count() <= 80, "{reason}");
            assert!(!reason.contains('\u{2014}'), "{reason}");
        }
        assert_eq!(
            stop_reason(&StopCause::StoppedByPerson, 4, true),
            "Phase 4 is built. The loop stopped there, as you asked."
        );
    }

    #[test]
    fn every_resumable_stop_offers_ask_first_and_a_finalize_only_stop_does_not() {
        assert_eq!(
            stop_can(&["resume", "fix"]),
            ["ask", "resume", "fix", "dashboard"]
        );
        assert_eq!(stop_can(&["resume"]), ["ask", "resume", "dashboard"]);
        assert_eq!(stop_can(&["finalize"]), ["finalize", "dashboard"]);
        // Never twice when a caller already named it.
        assert_eq!(stop_can(&["ask", "resume"]), ["ask", "resume", "dashboard"]);
    }

    #[test]
    fn two_saves_of_one_file_never_share_a_temp_file() {
        let file = Path::new("home/loop-reports.json");
        let (one, two) = (temp_beside(file), temp_beside(file));
        assert_ne!(one, two);
        for temp in [one, two] {
            assert_eq!(temp.parent(), file.parent());
            assert!(temp
                .to_string_lossy()
                .contains(&std::process::id().to_string()));
            // The loop never commits a file with this ending.
            assert!(temp.to_string_lossy().ends_with(".loop-tmp"));
        }
    }

    #[test]
    fn a_prompt_behind_a_control_code_is_seen_and_a_half_printed_one_is_not() {
        let seen = Arc::new(Mutex::new(
            "FAKE-AGENT ready\r\n\u{1b}[?25lARGS one\r\nARGS tw".to_string(),
        ));
        assert_eq!(launched_prompts(&seen), ["one"]);
    }

    #[test]
    fn asking_twice_keeps_the_ask_agent_and_is_never_refused() {
        let (agent, seen) = fake_agent_manager(Path::new("."));
        let launch = fake_agent_launch();
        start_asking(&agent, &launch, ask_prompt("specs/x")).unwrap();
        wait_for_generations(&seen, 1);
        // The refusal the stopped screen once showed came from this second press.
        start_asking(&agent, &launch, ask_prompt("specs/x")).unwrap();
        assert_eq!(
            launched_prompts(&seen),
            vec![ask_prompt("specs/x")],
            "the running Ask agent answers the second press; no second agent starts"
        );
        agent.stop();
    }

    #[test]
    fn asking_leaves_the_session_on_screen_and_fixing_together_still_forgets_it() {
        let (agent, seen) = fake_agent_manager(Path::new("."));
        let forgets = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&forgets);
        agent.set_forget_session(Arc::new(move || *lock(&counter) += 1));
        let launch = fake_agent_launch();

        start_asking(&agent, &launch, ask_prompt("specs/x")).unwrap();
        wait_for_generations(&seen, 1);
        assert_eq!(*lock(&forgets), 0, "Ask must join the session on screen");

        // The Ask agent is still running when the next button is pressed, as in
        // the app: Fix together with an agent replaces it and forgets the session.
        start_with(&agent, &launch, fix_prompt("specs/x")).unwrap();
        wait_for_generations(&seen, 2);
        assert_eq!(
            *lock(&forgets),
            1,
            "Fix together with an agent must forget the session"
        );
        let prompts = launched_prompts(&seen);
        assert_eq!(
            prompts,
            vec![ask_prompt("specs/x"), fix_prompt("specs/x")],
            "the fix prompt replaced the Ask agent's"
        );
        agent.stop();
    }

    #[test]
    fn resuming_the_loop_after_asking_replaces_the_ask_agent_and_forgets_the_session() {
        let (agent, seen) = fake_agent_manager(Path::new("."));
        let forgets = Arc::new(Mutex::new(0));
        let counter = Arc::clone(&forgets);
        agent.set_forget_session(Arc::new(move || *lock(&counter) += 1));
        let launch = fake_agent_launch();

        start_asking(&agent, &launch, ask_prompt("specs/x")).unwrap();
        wait_for_generations(&seen, 1);
        assert_eq!(*lock(&forgets), 0, "Ask must join the session on screen");

        let row = strength_rows()["balanced"].clone();
        start_phase_with(
            &agent,
            &launch,
            "resume prompt".into(),
            Some((Strength::Balanced, &row)),
        )
        .unwrap();
        wait_for_generations(&seen, 2);
        assert_eq!(*lock(&forgets), 1, "Resume must forget the session");
        assert_eq!(
            launched_prompts(&seen),
            vec![ask_prompt("specs/x"), "resume prompt".to_string()],
            "the resumed phase replaced the Ask agent's"
        );
        agent.stop();
    }

    /// Everything the agents printed, escape sequences and carriage
    /// returns taken out.
    fn plain_output(seen: &Arc<Mutex<String>>) -> String {
        let text = lock(seen).clone();
        let mut out = String::new();
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '\u{1b}' => match chars.next() {
                    Some('[') => {
                        for c in chars.by_ref() {
                            if ('@'..='~').contains(&c) {
                                break;
                            }
                        }
                    }
                    Some(']') => {
                        while let Some(c) = chars.next() {
                            if c == '\u{7}' {
                                break;
                            }
                            if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                                chars.next();
                                break;
                            }
                        }
                    }
                    _ => {}
                },
                '\r' => {}
                c => out.push(c),
            }
        }
        out
    }

    /// The `ARGS` lines the fake agent has printed, one per generation, in the
    /// order they started: the prompts each launch ran with. A line still being
    /// printed does not count yet.
    fn launched_prompts(seen: &Arc<Mutex<String>>) -> Vec<String> {
        plain_output(seen)
            .split_inclusive('\n')
            .filter(|line| line.ends_with('\n'))
            .filter_map(|line| {
                line.trim()
                    .strip_prefix("ARGS")
                    .map(|rest| rest.trim().to_string())
            })
            .collect()
    }

    /// A plain folder to run the fake agent in: no git or specs needed, the
    /// manager only spawns the program there.
    fn agent_folder(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("plan2code-agent-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn wait_for_generations(seen: &Arc<Mutex<String>>, count: usize) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            if launched_prompts(seen).len() >= count {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!(
            "never saw {count} agent generations; the fake agent printed {:?}. No ARGS line means target/debug/fake-agent is older than its source: touch fake-agent/src/main.rs",
            lock(seen).as_str()
        );
    }

    #[test]
    fn new_session_opens_the_dashboard_not_the_phase_prompt_again() {
        let folder = agent_folder("restart");
        let (agent, seen) = fake_agent_manager(&folder);
        // The loop's cold start, then the usual fresh start: both transient.
        start_with(&agent, &fake_agent_launch(), "phase one prompt".into()).unwrap();
        wait_for_generations(&seen, 1);
        start_with(&agent, &fake_agent_launch(), "phase two prompt".into()).unwrap();
        wait_for_generations(&seen, 2);
        // New Session starts on the placeholder brief, not the last prompt.
        agent.restart(false).unwrap();
        wait_for_generations(&seen, 3);
        assert_eq!(
            launched_prompts(&seen),
            vec![
                "phase one prompt".to_string(),
                "phase two prompt".to_string(),
                String::new()
            ],
            "a transient prompt must never become what Restart starts again"
        );
        agent.stop();
    }

    #[test]
    fn a_real_brief_survives_a_transient_prompt() {
        let folder = agent_folder("brief");
        let (agent, seen) = fake_agent_manager(&folder);
        let (kind, model, effort, mode) = fake_agent_launch();
        agent
            .start(
                kind,
                model,
                effort,
                mode,
                Some("the original brief".to_string()),
            )
            .unwrap();
        wait_for_generations(&seen, 1);
        agent.start_fresh("a phase prompt".into()).unwrap();
        wait_for_generations(&seen, 2);
        agent.restart(false).unwrap();
        wait_for_generations(&seen, 3);
        assert_eq!(
            launched_prompts(&seen),
            vec![
                "the original brief".to_string(),
                "a phase prompt".to_string(),
                "the original brief".to_string()
            ],
            "Restart starts the stored brief again"
        );
        agent.stop();
    }

    // ------------------------------------------------ extra review rounds in a phase

    fn quick_limits() -> Limits {
        Limits {
            watch_every: Duration::from_millis(20),
            notice_wait: Duration::from_secs(20),
            ..Limits::default()
        }
    }

    /// A `roundOutcome` the way a round agent posts it; the reviewer lists the
    /// Warning it found as unfixed, the fixer says what its round left.
    fn round_json(round: u32, role: &str, critical: u32, warning: u32) -> Value {
        let mut value = json!({
            "round": round, "role": role, "result": "passed", "reason": null,
            "summary": "Round done",
            "review": { "critical": critical, "warning": warning, "suggestion": 0,
                "fixed": [], "unfixed": [], "suggestions": [] },
            "tests": { "ran": true, "passed": true, "summary": "ok" },
        });
        if role != "fixer" {
            value["report"] = json!("report");
        }
        if role == "reviewer" {
            value.as_object_mut().unwrap().remove("tests");
            if warning > 0 {
                value["review"]["unfixed"] =
                    json!([{ "title": "Close the handle", "file": "work.txt" }]);
            }
        }
        value
    }

    /// What the player saw of a round session before it answered.
    struct Seen {
        scope: String,
        banner: String,
    }

    /// Answer the phase's extra round sessions in order: wait for each one the
    /// driver starts, read its scope file and the banner, hand the driver its
    /// page (as the app's notice does) and post its `roundOutcome`.
    fn play_rounds(
        ctx: &Ctx,
        script: Vec<(u32, &'static str, Value)>,
    ) -> thread::JoinHandle<Vec<Seen>> {
        let ctx = ctx.clone();
        thread::spawn(move || {
            let mut seen = Vec::new();
            for (round, role, outcome) in script {
                let want = match role {
                    "reviewer" => Role::Reviewer,
                    "fixer" => Role::Fixer,
                    _ => Role::Both,
                };
                wait_until("a round session to wait for", || {
                    lock(&ctx.slot)
                        .as_ref()
                        .and_then(|rec| rec.round_wait.as_ref())
                        .is_some_and(|w| w.round == round && w.role == want && w.sid.is_none())
                });
                let (phase, banner) = {
                    let guard = lock(&ctx.slot);
                    let rec = guard.as_ref().unwrap();
                    (rec.phases[rec.current].n, state_event(rec).step)
                };
                let dir = ctx
                    .home
                    .join("loop-phase-rounds")
                    .join(format!("{}-phase-{phase}", ctx.run_id))
                    .join(format!("round-{round}-{role}-t0"));
                let scope = std::fs::read_to_string(dir.join("scope.md")).expect("a scope file");
                let sid = format!("r{round}{role}");
                let folder = ctx.home.join("sessions").join(&sid);
                std::fs::create_dir_all(&folder).unwrap();
                let post = |state: &Value| {
                    let mut state = state.clone();
                    state["schema"] = json!(crate::session_reader::SCHEMA);
                    std::fs::write(folder.join("state.json.tmp"), state.to_string()).unwrap();
                    std::fs::rename(folder.join("state.json.tmp"), folder.join("state.json"))
                        .unwrap();
                    state
                };
                let locked =
                    post(&json!({ "loop": { "driving": true, "round": round, "role": role } }));
                note_page(&ctx.slot, "review", &sid, &locked);
                let mut done = locked.clone();
                done["roundOutcome"] = outcome;
                done["docs"] = json!([{ "id": "report", "kind": "report", "title": "Review round",
                    "blocks": [{ "id": "r", "md": "Found things to fix." }] }]);
                post(&done);
                seen.push(Seen { scope, banner });
            }
            seen
        })
    }

    /// A phase report whose own review left one Warning, the way a phase agent
    /// that could not fix it reports it.
    fn findings_report(phase: u32) -> Value {
        let mut report = good_report(phase);
        report["result"] = json!("failed");
        report["reason"] = json!("findings");
        report["review"] = json!({
            "ran": true, "recheck": true,
            "left": { "critical": 0, "warning": 1, "suggestion": 0 },
            "unfixed": [{ "level": "warning", "title": "Close the handle", "file": "work.txt" }],
        });
        report
    }

    /// A running loop on a throwaway repo whose Phase 2 is built (tasks ticked,
    /// one file written) after the start snapshot the rounds measure from.
    fn built_phase(name: &str) -> (Ctx, PathBuf, PathBuf) {
        let repo = throwaway_repo(name);
        let (ctx, home) = running_loop(&repo, quick_limits());
        lock(&ctx.slot).as_mut().unwrap().phase_start =
            Some(round_boundary::snapshot(&repo).unwrap());
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join("work.txt"), "phase work\n").unwrap();
        (ctx, repo, home)
    }

    #[test]
    fn a_phase_with_a_warning_left_runs_fresh_rounds_then_commits_once() {
        if !harness_ready("extra rounds") {
            return;
        }
        let (ctx, repo, home) = built_phase("extra-rounds");
        let before = git_in(&repo, &["rev-list", "--count", "HEAD"]);
        write_session(&home, json!({ "loopOutcome": findings_report(2) }));
        let player = play_rounds(
            &ctx,
            vec![
                (1, "reviewer", round_json(1, "reviewer", 0, 1)),
                (1, "fixer", round_json(1, "fixer", 0, 1)),
                (2, "reviewer", round_json(2, "reviewer", 0, 0)),
            ],
        );
        assert!(tick(&ctx), "the clean round 2 lets the phase pass");
        let seen = player.join().unwrap();
        assert_eq!(seen[0].banner, "Review round 1 of 2");
        assert_eq!(seen[2].banner, "Review round 2 of 2");
        assert!(
            seen[0].scope.contains("everything the phase changed"),
            "{}",
            seen[0].scope
        );
        let diff = seen[0]
            .scope
            .lines()
            .find_map(|l| l.strip_prefix("- "))
            .unwrap();
        let diff = std::fs::read_to_string(diff).unwrap();
        assert!(diff.contains("work.txt"), "the whole phase diff: {diff}");
        assert!(
            seen[1].scope.contains("Close the handle")
                && seen[1].scope.contains("reviewer-report.md"),
            "the fixer is briefed with the unfixed list: {}",
            seen[1].scope
        );
        assert!(
            !seen[0].scope.contains("Close the handle"),
            "the reviewer sees no brief"
        );
        assert!(
            seen[2].scope.contains("previous round's changes"),
            "{}",
            seen[2].scope
        );
        let after = git_in(&repo, &["rev-list", "--count", "HEAD"]);
        assert_eq!(
            after.parse::<u32>().unwrap(),
            before.parse::<u32>().unwrap() + 1,
            "one commit for the phase"
        );
        assert_eq!(
            git_in(&repo, &["log", "-1", "--format=%s"]),
            "Add the driver"
        );
        assert!(git_in(&repo, &["show", "--name-only", "--format=", "HEAD"]).contains("work.txt"));
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Passed);
        assert_eq!(entry.rounds.len(), 2);
        assert_eq!((entry.rounds[0].warning, entry.rounds[1].warning), (1, 0));
        let md = loop_report::body_markdown(&lock(&ctx.slot).as_ref().unwrap().report);
        assert!(
            md.contains("Extra review rounds: 2 (left after: 0 Critical, 0 Warning)"),
            "{md}"
        );
        end_the_test(&ctx);
    }

    #[test]
    fn findings_left_after_the_rounds_judge_the_phase_with_those_counts() {
        if !harness_ready("extra rounds cap") {
            return;
        }
        let (mut ctx, repo, home) = built_phase("extra-rounds-cap");
        let events = Arc::new(Mutex::new(Vec::new()));
        let kept = Arc::clone(&events);
        ctx.hooks = Arc::new(Hooks {
            emit: Box::new(move |event: LoopStateEvent| lock(&kept).push(event)),
            attention: Box::new(|| {}),
        });
        lock(&ctx.slot).as_mut().unwrap().setup.review_rounds = 1;
        // The phase agent leaves two Warnings; the one round leaves one, so only
        // the last round's count can make the stop line say "1 Warning".
        let mut report = findings_report(2);
        report["review"]["left"]["warning"] = json!(2);
        report["review"]["unfixed"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "level": "warning", "title": "Name the timer", "file": "work.txt" }));
        write_session(&home, json!({ "loopOutcome": report }));
        let player = play_rounds(
            &ctx,
            vec![
                (1, "reviewer", round_json(1, "reviewer", 0, 1)),
                (1, "fixer", round_json(1, "fixer", 0, 1)),
            ],
        );
        assert!(
            !tick(&ctx),
            "a Warning left after the only round stops the phase"
        );
        player.join().unwrap();
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert!(
            entry.line.contains("1 Warning left after the re-check"),
            "{}",
            entry.line
        );
        assert_eq!(entry.rounds.len(), 1);
        assert_eq!(
            git_in(&repo, &["rev-list", "--count", "HEAD"]),
            "1",
            "nothing was committed"
        );
        // The window was last on the round's page (r1fixer); the stop card is
        // on the phase's (s1), so the end must name s1 for the window to show
        // it. Naming none left the window on the round's page for good.
        let ended = lock(&events)
            .iter()
            .rev()
            .find_map(|e| e.ended.clone())
            .expect("the end event");
        assert_eq!(ended.sid.as_deref(), Some("s1"));
        end_the_test(&ctx);
    }

    #[test]
    fn a_last_round_that_fixes_all_it_found_passes_the_phase() {
        if !harness_ready("extra rounds all fixed") {
            return;
        }
        let (ctx, repo, home) = built_phase("extra-rounds-all-fixed");
        lock(&ctx.slot).as_mut().unwrap().setup.review_rounds = 1;
        write_session(&home, json!({ "loopOutcome": findings_report(2) }));
        // A round counts what it found before fixing; both are listed as fixed.
        let mut fixer = round_json(1, "fixer", 0, 2);
        // Both are the round's own: the briefed "Close the handle" would not
        // count toward what it found.
        fixer["review"]["fixed"] = json!([
            { "title": "Name the timer", "file": "work.txt" },
            { "title": "Free the buffer", "file": "work.txt" },
        ]);
        // The reviewer names exactly what the fixer then fixes.
        let mut reviewer = round_json(1, "reviewer", 0, 2);
        reviewer["review"]["unfixed"] = json!([
            { "title": "Name the timer", "file": "work.txt" },
            { "title": "Free the buffer", "file": "work.txt" },
        ]);
        let player = play_rounds(&ctx, vec![(1, "reviewer", reviewer), (1, "fixer", fixer)]);
        assert!(tick(&ctx), "nothing is left, so the phase passes");
        player.join().unwrap();
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Passed, "{}", entry.line);
        let md = loop_report::body_markdown(&lock(&ctx.slot).as_ref().unwrap().report);
        assert!(
            md.contains(
                "(left after: 0 Critical, 0 Warning; the last round's 2 fixes were not re-checked)"
            ),
            "{md}"
        );
        end_the_test(&ctx);
    }

    #[test]
    fn a_finding_an_earlier_round_left_unfixed_still_stops_the_phase() {
        if !harness_ready("extra rounds carried") {
            return;
        }
        let (ctx, repo, home) = built_phase("extra-rounds-carried");
        lock(&ctx.slot).as_mut().unwrap().setup.review_rounds = 2;
        write_session(&home, json!({ "loopOutcome": findings_report(2) }));
        // Round 1 cannot fix its Warning; round 2 looks only at round 1's diff,
        // finds another and fixes it, so it never sees the first again.
        let mut fixer1 = round_json(1, "fixer", 0, 1);
        fixer1["review"]["unfixed"] = json!([{ "title": "Close the handle", "file": "work.txt" }]);
        let mut reviewer2 = round_json(2, "reviewer", 0, 1);
        reviewer2["review"]["unfixed"] = json!([{ "title": "Name the timer", "file": "work.txt" }]);
        let mut fixer2 = round_json(2, "fixer", 0, 1);
        fixer2["review"]["fixed"] = json!([{ "title": "Name the timer", "file": "work.txt" }]);
        let player = play_rounds(
            &ctx,
            vec![
                (1, "reviewer", round_json(1, "reviewer", 0, 1)),
                (1, "fixer", fixer1),
                (2, "reviewer", reviewer2),
                (2, "fixer", fixer2),
            ],
        );
        assert!(!tick(&ctx), "the Warning round 1 left is still open");
        player.join().unwrap();
        let entry = last_entry_saved(&home, &repo);
        assert_eq!(entry.result, EntryResult::Stopped);
        assert!(
            entry.line.contains("1 Warning left after the re-check"),
            "{}",
            entry.line
        );
        // The stop clears the record, so the report is read back from disk.
        let saved = loop_report::load(&home, &repo, "specs/lunch").expect("a saved report");
        let md = loop_report::body_markdown(&saved);
        assert!(md.contains("(left after: 0 Critical, 1 Warning;"), "{md}");
        end_the_test(&ctx);
    }

    #[test]
    fn no_rounds_run_when_nothing_is_left_when_they_are_zero_or_when_review_is_off() {
        if !harness_ready("extra rounds skipped") {
            return;
        }
        // Nothing left: the phase commits as before and no round folder appears.
        let (ctx, repo, home) = built_phase("extra-none");
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx));
        assert!(last_entry_saved(&home, &repo).rounds.is_empty());
        assert!(!home.join("loop-phase-rounds").exists());
        end_the_test(&ctx);
        // Zero rounds: the Warning stops the phase as it always did.
        let (ctx, repo, home) = built_phase("extra-zero");
        lock(&ctx.slot).as_mut().unwrap().setup.review_rounds = 0;
        write_session(&home, json!({ "loopOutcome": findings_report(2) }));
        assert!(!tick(&ctx));
        assert!(last_entry_saved(&home, &repo).rounds.is_empty());
        assert!(!home.join("loop-phase-rounds").exists());
        end_the_test(&ctx);
        // Review off: the setting means nothing, and the report judges as before.
        let (ctx, repo, home) = built_phase("extra-off");
        lock(&ctx.slot).as_mut().unwrap().setup.review = false;
        write_session(&home, json!({ "loopOutcome": findings_report(2) }));
        let _ = tick(&ctx);
        assert!(last_entry_saved(&home, &repo).rounds.is_empty());
        assert!(!home.join("loop-phase-rounds").exists());
        end_the_test(&ctx);
    }

    // ------------------------------------------------ pinned behavior
    //
    // What the loop does today, written out in full: a change to any of it must
    // show up here as a deliberate edit.

    mod pinned_prompts {
        use super::*;
        use FixLevel::{Critical, Suggestion, Warning};
        use FixMode::{Levels, Smart};
        use OnQuestion::{Guess, Pause, Stop};

        /// Review, fix mode, fix levels, on question, the whole prompt.
        type Row = (bool, FixMode, &'static [FixLevel], OnQuestion, &'static str);

        const ROWS: &[Row] = &[
            (
                true,
                Smart,
                &[Critical, Warning, Suggestion],
                Guess,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix smart --guess",
            ),
            (
                true,
                Smart,
                &[Critical, Warning, Suggestion],
                Stop,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix smart",
            ),
            (
                true,
                Smart,
                &[Critical, Warning, Suggestion],
                Pause,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix smart",
            ),
            (
                true,
                Levels,
                &[Critical],
                Guess,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical --guess",
            ),
            (
                true,
                Levels,
                &[Critical],
                Stop,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical",
            ),
            (
                true,
                Levels,
                &[Critical],
                Pause,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical",
            ),
            (
                true,
                Levels,
                &[Warning],
                Guess,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix warning --guess",
            ),
            (
                true,
                Levels,
                &[Warning],
                Stop,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix warning",
            ),
            (
                true,
                Levels,
                &[Warning],
                Pause,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix warning",
            ),
            (
                true,
                Levels,
                &[Suggestion],
                Guess,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix suggestion --guess",
            ),
            (
                true,
                Levels,
                &[Suggestion],
                Stop,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix suggestion",
            ),
            (
                true,
                Levels,
                &[Suggestion],
                Pause,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix suggestion",
            ),
            (
                true,
                Levels,
                &[Critical, Warning, Suggestion],
                Guess,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical,warning,suggestion --guess",
            ),
            (
                true,
                Levels,
                &[Critical, Warning, Suggestion],
                Stop,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical,warning,suggestion",
            ),
            (
                true,
                Levels,
                &[Critical, Warning, Suggestion],
                Pause,
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical,warning,suggestion",
            ),
            (
                false,
                Smart,
                &[Critical, Warning, Suggestion],
                Guess,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2 --guess",
            ),
            (
                false,
                Smart,
                &[Critical, Warning, Suggestion],
                Stop,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Smart,
                &[Critical, Warning, Suggestion],
                Pause,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Critical],
                Guess,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2 --guess",
            ),
            (
                false,
                Levels,
                &[Critical],
                Stop,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Critical],
                Pause,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Warning],
                Guess,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2 --guess",
            ),
            (
                false,
                Levels,
                &[Warning],
                Stop,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Warning],
                Pause,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Suggestion],
                Guess,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2 --guess",
            ),
            (
                false,
                Levels,
                &[Suggestion],
                Stop,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Suggestion],
                Pause,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Critical, Warning, Suggestion],
                Guess,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2 --guess",
            ),
            (
                false,
                Levels,
                &[Critical, Warning, Suggestion],
                Stop,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
            (
                false,
                Levels,
                &[Critical, Warning, Suggestion],
                Pause,
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2",
            ),
        ];

        #[test]
        fn every_mix_of_review_fix_and_question_has_this_exact_prompt() {
            assert_eq!(ROWS.len(), 30);
            for &(review, fix_mode, fix, on_question, expected) in ROWS {
                let setup = LoopSetup {
                    review,
                    fix_mode,
                    fix: fix.to_vec(),
                    on_question,
                    ..LoopSetup::default()
                };
                assert_eq!(
                    phase_prompt("specs/lunch", 2, &setup),
                    expected,
                    "review {review}, {fix_mode:?} {fix:?}, {on_question:?}"
                );
            }
        }
    }

    // The judge, one row per case.

    fn judge_setup(review: bool, fix_mode: FixMode, fix: &[FixLevel]) -> LoopSetup {
        LoopSetup {
            review,
            fix_mode,
            fix: fix.to_vec(),
            on_question: OnQuestion::Pause,
            ..LoopSetup::default()
        }
    }

    /// A passed report whose review ran, triage included.
    fn triaged() -> Outcome {
        let mut outcome = passed();
        outcome.review.as_mut().unwrap().triage = Some(Triage {
            ran: true,
            skipped: Vec::new(),
        });
        outcome
    }

    fn with_left(level: FixLevel) -> Outcome {
        let mut outcome = triaged();
        let left = &mut outcome.review.as_mut().unwrap().left;
        match level {
            FixLevel::Critical => left.critical = 1,
            FixLevel::Warning => left.warning = 1,
            FixLevel::Suggestion => left.suggestion = 1,
        }
        outcome
    }

    fn with_tests(summary: &str, expected: &[&str]) -> Outcome {
        let mut outcome = triaged();
        outcome.tests = Some(TestsPart {
            ran: true,
            passed: false,
            summary: summary.into(),
            failing: vec!["a".into(), "b".into()],
            expected_failures: expected.iter().map(|s| s.to_string()).collect(),
        });
        outcome
    }

    fn failed_for(reason: &str, summary: &str) -> Outcome {
        let mut outcome = triaged();
        outcome.result = "failed".into();
        outcome.reason = Some(reason.into());
        outcome.summary = summary.into();
        outcome
    }

    #[test]
    fn pinned_decisions() {
        use FixLevel::{Critical, Suggestion, Warning};
        use FixMode::{Levels, Smart};

        let ok = || Verdict::Approve { warnings: vec![] };
        let warns = |text: &str| Verdict::Approve {
            warnings: vec![text.to_string()],
        };
        let no = |text: &str| Verdict::Refuse(text.to_string());
        let clean = || status(4, 0, 0, 0);
        let all: &[FixLevel] = &[Critical, Warning, Suggestion];
        let smart = || judge_setup(true, Smart, all);
        let asking = |on_question| LoopSetup {
            on_question,
            ..smart()
        };

        let mut rows: Vec<(&str, Outcome, Value, LoopSetup, Verdict)> =
            vec![("passed and clean", triaged(), clean(), smart(), ok())];

        // Leftovers: smart pick, then each level list.
        let crit = || no("1 Critical left after the re-check");
        let warn = || no("1 Warning left after the re-check");
        let sugg = || warns("1 Suggestion left unfixed");
        let lists: [(&str, FixMode, &[FixLevel], [Verdict; 3]); 5] = [
            ("smart", Smart, all, [crit(), warn(), sugg()]),
            (
                "levels critical",
                Levels,
                &[Critical],
                [crit(), ok(), sugg()],
            ),
            ("levels warning", Levels, &[Warning], [ok(), warn(), sugg()]),
            (
                "levels suggestion",
                Levels,
                &[Suggestion],
                [ok(), ok(), sugg()],
            ),
            ("levels all", Levels, all, [crit(), warn(), sugg()]),
        ];
        for (name, fix_mode, fix, expected) in lists {
            for (level, verdict) in [Critical, Warning, Suggestion].into_iter().zip(expected) {
                rows.push((
                    name,
                    with_left(level),
                    clean(),
                    judge_setup(true, fix_mode, fix),
                    verdict,
                ));
            }
        }

        let mut both = with_left(Critical);
        both.review.as_mut().unwrap().left.warning = 2;
        rows.push((
            "two levels left",
            both.clone(),
            clean(),
            smart(),
            no("1 Critical / 2 Warning left after the re-check"),
        ));

        // Tests.
        rows.push((
            "failed tests",
            with_tests("2 of 9 failed", &[]),
            clean(),
            smart(),
            no("its tests ran and failed: 2 of 9 failed"),
        ));
        rows.push((
            "failed tests, not all expected, no summary",
            with_tests("", &["a"]),
            clean(),
            smart(),
            no("its tests ran and failed"),
        ));
        rows.push((
            "failed tests, all expected",
            with_tests("2 of 9 failed", &["a", "b"]),
            clean(),
            smart(),
            warns("2 test(s) failed as the phase's Notes expect: a, b"),
        ));

        // The report's own failure, by reason.
        for (reason, words) in [
            ("tests", "its tests failed"),
            ("findings", "the review left findings it had to fix"),
            ("blocked", "a task is blocked"),
            ("conflict", "the spec conflicts with the code"),
            ("other", "it reported a failure"),
        ] {
            rows.push((reason, failed_for(reason, ""), clean(), smart(), no(words)));
        }
        rows.push((
            "failed with a summary",
            failed_for("tests", "All 4 tasks done"),
            clean(),
            smart(),
            no("its tests failed. The agent said: All 4 tasks done"),
        ));
        rows.push((
            "failed for another reason with a summary",
            failed_for("other", "Ran out"),
            clean(),
            smart(),
            no("it reported a failure: Ran out"),
        ));
        let mut counted_findings = failed_for("findings", "");
        counted_findings.review.clone_from(&both.review);
        rows.push((
            "failed for findings, counted",
            counted_findings,
            clean(),
            smart(),
            no("the review left findings it had to fix (1 Critical / 2 Warning)"),
        ));

        // The spec's own marks.
        rows.push((
            "blocked task",
            triaged(),
            status(2, 1, 1, 0),
            smart(),
            no("the spec disagrees: 1 blocked, 1 still open"),
        ));
        rows.push((
            "open tasks",
            triaged(),
            status(2, 0, 2, 0),
            smart(),
            no("the spec disagrees: 0 blocked, 2 still open"),
        ));
        for (on_question, verdict) in [
            (OnQuestion::Guess, ok()),
            (OnQuestion::Stop, no("assumed tasks without best guess")),
            (OnQuestion::Pause, no("assumed tasks without best guess")),
        ] {
            rows.push((
                "assumed task",
                triaged(),
                status(3, 0, 0, 1),
                asking(on_question),
                verdict,
            ));
        }

        // The review itself.
        let mut none = triaged();
        none.review = None;
        rows.push((
            "missing review",
            none.clone(),
            clean(),
            smart(),
            no("review did not run"),
        ));
        rows.push((
            "missing review, review off",
            none,
            clean(),
            judge_setup(false, Smart, all),
            ok(),
        ));
        let mut skipped = triaged();
        skipped.review.as_mut().unwrap().triage = Some(Triage {
            ran: true,
            skipped: vec![finding(Critical)],
        });
        rows.push((
            "skipped Critical",
            skipped.clone(),
            clean(),
            smart(),
            no("1 Critical skipped by the triage"),
        ));
        rows.push((
            "skipped Critical, by level",
            skipped,
            clean(),
            judge_setup(true, Levels, all),
            ok(),
        ));

        for (at, (name, outcome, phase_status, setup, expected)) in rows.into_iter().enumerate() {
            assert_eq!(
                judge_outcome(&outcome, &phase_status, &setup),
                expected,
                "row {at}: {name}"
            );
        }
    }

    // What a loop commits, and what it tells the page when it ends.

    /// Point the loop's console at a stand-in that keeps every posted patch.
    fn record_posts(ctx: &mut Ctx) -> PathBuf {
        let dir = ctx.home.parent().unwrap().join("fake-console");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("console.mjs"),
            r#"import { appendFileSync } from "node:fs";
let text = "";
process.stdin.on("data", (d) => (text += d));
process.stdin.on("end", () =>
  appendFileSync(new URL("posts.ndjson", import.meta.url), text + "\n"),
);
"#,
        )
        .unwrap();
        ctx.console_dir.clone_from(&dir);
        dir.join("posts.ndjson")
    }

    /// The posted patches that end a loop.
    fn end_patches(posts: &Path) -> Vec<Value> {
        std::fs::read_to_string(posts)
            .expect("a post")
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|patch| patch["loopEnd"].is_object())
            .collect()
    }

    /// The last commit's files and whole message.
    fn last_commit(repo: &Path) -> (String, String) {
        (
            git_in(repo, &["show", "--name-only", "--format=", "HEAD"]),
            git_in(repo, &["log", "-1", "--format=%B"]),
        )
    }

    #[test]
    fn pinned_commits_and_the_end_of_a_finished_loop() {
        if !harness_ready("pinned finished loop") {
            return;
        }
        let repo = throwaway_repo("pinned-finished");
        let (mut ctx, home) = running_loop(&repo, Limits::default());
        let posts = record_posts(&mut ctx);
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join("work2.txt"), "two\n").unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx), "the loop goes on to Phase 3");
        assert_eq!(
            last_commit(&repo),
            (
                "specs/lunch/overview.md\nspecs/lunch/phase-2.md\nwork2.txt".to_string(),
                "Add the driver\n\nAI Assisted".to_string()
            )
        );
        let first = git_in(&repo, &["rev-parse", "--short", "HEAD"]);

        // The next phase's session opens as the same stand-in session.
        lock(&ctx.slot).as_mut().unwrap().sid = Some("s1".into());
        finish_phase_tasks(&repo, 3);
        std::fs::write(repo.join("work3.txt"), "three\n").unwrap();
        let mut report = good_report(3);
        report["subject"] = json!("Add the votes");
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(!tick(&ctx), "the last phase ends the loop");
        assert_eq!(
            last_commit(&repo),
            (
                "specs/lunch/overview.md\nspecs/lunch/phase-3.md\nwork3.txt".to_string(),
                "Add the votes\n\nAI Assisted".to_string()
            )
        );
        let second = git_in(&repo, &["rev-parse", "--short", "HEAD"]);
        assert_eq!(git_in(&repo, &["rev-list", "--count", "HEAD"]), "3");

        // The summary's name carries the day, so it is read from the folder.
        let summary = std::fs::read_dir(repo.join("specs/lunch"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .find(|name| name.starts_with("LOOP-SUMMARY-"))
            .expect("a summary file");
        assert_eq!(
            end_patches(&posts),
            vec![json!({
                "docs": [{
                    "id": "loop-summary",
                    "title": "Loop summary",
                    "blocks": [{ "id": "body", "file": format!("specs/lunch/{summary}") }],
                }],
                "loopEnd": {
                    "kind": "finished",
                    "line": "All 2 phases built",
                    "phases": [
                        { "n": 2, "name": "P2", "commit": first, "unfixed": 0, "retries": 0,
                          "fixed": 0, "skipped": 0, "left": 0, "assumed": 0, "decisions": 0 },
                        { "n": 3, "name": "P3", "commit": second, "unfixed": 0, "retries": 0,
                          "fixed": 0, "skipped": 0, "left": 0, "assumed": 0, "decisions": 0 },
                    ],
                    "uncommitted": [],
                    "boards": 0,
                    "can": ["finalize", "dashboard"],
                    "evidence": "loop-summary",
                },
            })]
        );
        end_the_test(&ctx);
    }

    #[test]
    fn pinned_end_of_a_loop_stopped_by_a_leftover_warning_which_commits_nothing() {
        if !harness_ready("pinned stopped loop") {
            return;
        }
        let repo = throwaway_repo("pinned-stopped");
        let (mut ctx, home) = running_loop(&repo, Limits::default());
        let posts = record_posts(&mut ctx);
        // No extra review rounds, so the Warning reaches the judge as reported.
        lock(&ctx.slot).as_mut().unwrap().setup.review_rounds = 0;
        let head = git_in(&repo, &["rev-parse", "HEAD"]);
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join("work.txt"), "phase work\n").unwrap();
        let mut report = good_report(2);
        report["review"]["left"] = json!({ "critical": 0, "warning": 1, "suggestion": 0 });
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(!tick(&ctx), "the Warning stops the loop");
        assert_eq!(git_in(&repo, &["rev-parse", "HEAD"]), head);
        assert_eq!(git_in(&repo, &["diff", "--cached", "--name-only"]), "");
        let ends = end_patches(&posts);
        assert_eq!(ends.len(), 1);
        assert_eq!(
            ends[0]["loopEnd"],
            json!({
                "kind": "stopped",
                "line": "Phase 2 stopped: 1 Warning left after the re-check",
                "evidence": "evidence",
                "phases": [
                    { "n": 2, "name": "P2", "commit": null, "unfixed": 0, "retries": 0,
                      "fixed": 0, "skipped": 0, "left": 0, "assumed": 0, "decisions": 0 },
                    { "n": 3, "name": "P3", "commit": null, "unfixed": 0, "retries": 0,
                      "fixed": 0, "skipped": 0, "left": 0, "assumed": 0, "decisions": 0 },
                ],
                "uncommitted": ["specs/lunch/phase-2.md", "work.txt"],
                "boards": 0,
                "can": ["ask", "resume", "fix", "dashboard"],
                "reason": "Phase 2 stopped on a problem the loop cannot fix by itself.",
                "advice": "Press Fix together with an agent: it can read the report below, sort out the problem, and then you can press Continue building.",
                "recommend": "fix",
                "phase": 2,
            })
        );
        end_the_test(&ctx);
    }

    #[test]
    fn boards_never_hold_up_a_loop_or_join_its_commits_and_the_end_counts_them() {
        if !harness_ready("loop boards") {
            return;
        }
        const BOARD: &str = ".plan2code/boards/plan.canvas";
        const GONE: &str = ".plan2code/boards/gone.canvas";
        const NEW: &str = ".plan2code/boards/new.canvas";
        let repo = throwaway_repo("boards");
        write(&repo, BOARD, &board_text("0000000000000001", "was"));
        write(&repo, GONE, &board_text("0000000000000002", "was"));
        commit_everything(&repo, "Two boards");

        // Changed, new and deleted boards, one staged: Start takes the tree.
        write(&repo, BOARD, &board_text("0000000000000001", "edited"));
        write(&repo, NEW, &board_text("0000000000000003", "new"));
        std::fs::remove_file(repo.join(GONE)).unwrap();
        git_in(&repo, &["add", BOARD]);
        let rec = prepare_with(
            &repo,
            "specs/lunch",
            prepare_setup(),
            &LoopReport::new("specs/lunch", "now"),
            PermissionMode::Bypass,
            true,
            false,
        )
        .expect("changed boards leave the tree clean");
        assert!(rec.own_dirty.is_empty(), "{:?}", rec.own_dirty);
        assert_eq!(phase_baseline(&repo, &[]), Some(Vec::new()));
        // The person at work on a board is no sign of the agent working.
        assert_eq!(newest_work(&repo.join("no-session"), &repo), None);

        let (mut ctx, home) = running_loop(&repo, Limits::default());
        let posts = record_posts(&mut ctx);
        for n in [2, 3] {
            lock(&ctx.slot).as_mut().unwrap().sid = Some("s1".into());
            finish_phase_tasks(&repo, n);
            write(&repo, &format!("work{n}.txt"), "work\n");
            // The agent staged everything, boards too.
            git_in(&repo, &["add", "-A"]);
            write_session(&home, json!({ "loopOutcome": good_report(n) }));
            assert_eq!(tick(&ctx), n == 2);
            assert_eq!(
                last_commit(&repo).0,
                format!("specs/lunch/overview.md\nspecs/lunch/phase-{n}.md\nwork{n}.txt")
            );
        }
        let read = |path: &str| std::fs::read_to_string(repo.join(path)).ok();
        assert_eq!(read(BOARD), Some(board_text("0000000000000001", "edited")));
        assert_eq!(read(NEW), Some(board_text("0000000000000003", "new")));
        assert_eq!(read(GONE), None);
        let ends = end_patches(&posts);
        assert_eq!(ends[0]["loopEnd"]["kind"], "finished");
        assert_eq!(ends[0]["loopEnd"]["boards"], 3);
        end_the_test(&ctx);
    }

    #[test]
    fn a_loop_that_commits_never_starts_inside_an_open_merge() {
        if !harness_ready("open merge") {
            return;
        }
        let repo = throwaway_repo("open-merge");
        // Only a board is in conflict, which leaves the tree clean for a loop.
        open_merge(&repo, None);
        assert!(loop_tools::git_status_porcelain(&repo).unwrap().is_empty());
        let head = git_in(&repo, &["rev-parse", "HEAD"]);
        let start = |commit: bool, resuming: bool| {
            let setup = LoopSetup {
                commit,
                ..prepare_setup()
            };
            let report = LoopReport::new("specs/lunch", "now");
            let mode = PermissionMode::Bypass;
            prepare_with(&repo, "specs/lunch", setup, &report, mode, true, resuming)
        };
        for resuming in [false, true] {
            let err = start(true, resuming).expect_err("the merge is open");
            assert!(err.starts_with("A merge is still open."), "{err}");
        }
        assert!(
            start(false, false).is_ok(),
            "with commits off nothing ends it"
        );
        assert_eq!(git_in(&repo, &["rev-parse", "HEAD"]), head);
        assert!(repo.join(".git/MERGE_HEAD").exists());
    }

    #[test]
    fn a_stopped_loop_counts_boards_apart_from_the_uncommitted_files() {
        if !harness_ready("stopped boards") {
            return;
        }
        let repo = throwaway_repo("boards-stopped");
        let (mut ctx, home) = running_loop(&repo, Limits::default());
        let posts = record_posts(&mut ctx);
        lock(&ctx.slot).as_mut().unwrap().setup.review_rounds = 0;
        write(&repo, "work.txt", "work\n");
        write(&repo, ".plan2code/boards/plan.canvas", "one\n");
        let mut report = good_report(2);
        report["review"]["left"] = json!({ "critical": 0, "warning": 1, "suggestion": 0 });
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(!tick(&ctx));
        let end = &end_patches(&posts)[0]["loopEnd"];
        assert_eq!(end["kind"], "stopped");
        assert_eq!(end["uncommitted"], json!(["work.txt"]));
        assert_eq!(end["boards"], 1);
        end_the_test(&ctx);
    }

    /// The order of a passed phase: prepare, quick check, stage, mark, commit.
    #[test]
    fn pinned_order_of_prepare_check_stage_mark_and_commit() {
        if !harness_ready("pinned order") {
            return;
        }
        // The check writes down what is staged and changed as it runs, beside
        // the repository, then passes or fails.
        let probe = "git diff --cached --name-only > ../staged.txt && git diff --name-only > ../changed.txt";
        let build = |name: &str, check: String| {
            let repo = throwaway_repo(name);
            let (ctx, home) = running_loop(&repo, Limits::default());
            lock(&ctx.slot).as_mut().unwrap().setup.quick_check = check;
            finish_phase_tasks(&repo, 2);
            (repo, ctx, home)
        };
        let read = |repo: &Path, name: &str| {
            std::fs::read_to_string(repo.parent().unwrap().join(name))
                .map(|text| text.replace("\r\n", "\n"))
        };
        let overview =
            |repo: &Path| std::fs::read_to_string(repo.join("specs/lunch/overview.md")).unwrap();
        let untouched = "# Lunch - Overview\n\n## Phase Checklist\n\n- [/] [Phase 2: P2](./phase-2.md)\n- [ ] [Phase 3: P3](./phase-3.md)\n";

        // A refused subject (prepare) ends the phase before the check runs.
        let (repo, ctx, home) = build("pinned-order-prepare", probe.to_string());
        let mut report = good_report(2);
        report["subject"] = json!("Add \"quotes\"");
        write_session(&home, json!({ "loopOutcome": report }));
        assert!(!tick(&ctx));
        assert!(read(&repo, "staged.txt").is_err(), "the check never ran");
        let line = last_entry_saved(&home, &repo).line;
        assert!(
            line.starts_with("Phase 2 stopped: the commit message was refused: "),
            "{line}"
        );
        end_the_test(&ctx);

        // A failing check: it saw nothing staged or marked, and leaves no mark.
        let (repo, ctx, home) = build("pinned-order-check", format!("{probe} && exit 1"));
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        assert_eq!(
            last_entry_saved(&home, &repo).line,
            "Phase 2 stopped: the quick check failed"
        );
        assert_eq!(read(&repo, "staged.txt").unwrap(), "");
        assert_eq!(
            read(&repo, "changed.txt").unwrap(),
            "specs/lunch/phase-2.md\n"
        );
        assert_eq!(overview(&repo), untouched);
        let phase_file = std::fs::read_to_string(repo.join("specs/lunch/phase-2.md")).unwrap();
        assert!(!phase_file.contains("Approved by the Implementation Loop"));
        assert_eq!(git_in(&repo, &["diff", "--cached", "--name-only"]), "");
        assert_eq!(git_in(&repo, &["rev-list", "--count", "HEAD"]), "1");
        end_the_test(&ctx);

        // A file the staging refuses: the check has run, and nothing is marked.
        let (repo, ctx, home) = build("pinned-order-stage", probe.to_string());
        std::fs::write(repo.join(".env"), "KEY=1\n").unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(!tick(&ctx));
        assert_eq!(read(&repo, "staged.txt").unwrap(), "");
        assert_eq!(overview(&repo), untouched);
        assert_eq!(git_in(&repo, &["rev-list", "--count", "HEAD"]), "1");
        end_the_test(&ctx);

        // The commit comes last: its hook already sees the mark, staged.
        let (repo, ctx, home) = build("pinned-order-commit", probe.to_string());
        add_failing_hook(&repo, "unused");
        // The same file, rewritten to look and let the commit through.
        std::fs::write(
            repo.join(".git/hooks/pre-commit"),
            "#!/bin/sh\ngit show :specs/lunch/overview.md > ../at-commit.txt\n",
        )
        .unwrap();
        write_session(&home, json!({ "loopOutcome": good_report(2) }));
        assert!(tick(&ctx));
        assert_eq!(read(&repo, "staged.txt").unwrap(), "");
        assert_eq!(
            read(&repo, "at-commit.txt").unwrap(),
            "# Lunch - Overview\n\n## Phase Checklist\n\n- [x] [Phase 2: P2](./phase-2.md)\n- [ ] [Phase 3: P3](./phase-3.md)\n"
        );
        end_the_test(&ctx);
    }

    // Every prompt a phase with extra review rounds starts an agent on.

    /// `play_rounds` one session at a time, waiting before each answer for its
    /// agent to have printed its prompt, so the next start cannot end it before
    /// the prompt is read back.
    fn play_rounds_heard(
        ctx: &Ctx,
        seen: &Arc<Mutex<String>>,
        script: Vec<(u32, &'static str, Value)>,
    ) -> thread::JoinHandle<()> {
        let (ctx, seen) = (ctx.clone(), Arc::clone(seen));
        thread::spawn(move || {
            for (at, step) in script.into_iter().enumerate() {
                // The phase's own prompt, then one per session so far.
                wait_for_generations(&seen, at + 2);
                play_rounds(&ctx, vec![step]).join().unwrap();
            }
        })
    }

    #[test]
    fn pinned_prompts_of_a_phase_with_two_extra_review_rounds() {
        if !harness_ready("pinned round prompts") {
            return;
        }
        let repo = throwaway_repo("pinned-round-prompts");
        let (ctx, home, seen) = running_loop_seen(&repo, quick_limits());
        // Wide, so the terminal never wraps a long prompt.
        ctx.agent.resize(2000, 40).unwrap();
        start_phase(&ctx, 0).unwrap();
        wait_for_generations(&seen, 1);
        lock(&ctx.slot).as_mut().unwrap().sid = Some("s1".into());
        finish_phase_tasks(&repo, 2);
        std::fs::write(repo.join("work.txt"), "phase work\n").unwrap();
        write_session(&home, json!({ "loopOutcome": findings_report(2) }));
        let player = play_rounds_heard(
            &ctx,
            &seen,
            vec![
                (1, "reviewer", round_json(1, "reviewer", 0, 1)),
                (1, "fixer", round_json(1, "fixer", 0, 1)),
                (2, "reviewer", round_json(2, "reviewer", 0, 0)),
            ],
        );
        assert!(tick(&ctx), "the clean round 2 lets the phase pass");
        player.join().unwrap();
        // The four of this phase, then the next phase's start.
        wait_for_generations(&seen, 5);

        // The rounds' folder is under the test's own console home. Quotes (a
        // temp folder with a space) are pinned by round_prompt's own test.
        let rounds = ctx
            .home
            .join("loop-phase-rounds")
            .join(format!("{}-phase-2", ctx.run_id))
            .display()
            .to_string();
        let prompts: Vec<String> = launched_prompts(&seen)
            .iter()
            .map(|p| {
                p.replace('"', "")
                    .replace(&rounds, "<rounds>")
                    .replace('\\', "/")
            })
            .collect();
        assert_eq!(
            prompts,
            [
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical,warning,suggestion",
                "/plan2code-review --web --loop --round 1 --role reviewer --scope-file <rounds>/round-1-reviewer-t0/scope.md",
                "/plan2code-review --web --loop --round 1 --role fixer --scope-file <rounds>/round-1-fixer-t0/scope.md",
                "/plan2code-review --web --loop --round 2 --role reviewer --scope-file <rounds>/round-2-reviewer-t0/scope.md",
                "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 3 --fix critical,warning,suggestion",
            ]
        );
        end_the_test(&ctx);
    }

    /// The setup's whole JSON shape: no key is added, renamed or dropped
    /// without this test changing.
    #[test]
    fn pinned_setup_json() {
        assert_eq!(
            serde_json::to_value(LoopSetup::default()).unwrap(),
            json!({
                "review": true,
                "reviewRounds": 2,
                "fixMode": "smart",
                "fix": ["critical", "warning", "suggestion"],
                "commit": true,
                "onQuestion": "guess",
                "afterLast": "offer-finalize",
                "quickCheck": "",
                "retryOnce": true,
                "silenceMinutes": 20,
                "notifyKind": "query",
                "notifyUrl": "",
                "notifyParam": "message",
                "notifyPhases": false,
                "phaseStrength": false,
                "strengths": {},
            })
        );
        // Reading an empty entry gives the same defaults, except that a
        // missing fix mode reads as by level.
        let empty: LoopSetup = serde_json::from_value(json!({})).unwrap();
        assert_eq!(
            empty,
            LoopSetup {
                fix_mode: FixMode::Levels,
                ..LoopSetup::default()
            }
        );
        // Every value set away from its default reads and writes unchanged.
        let full = json!({
            "review": false,
            "reviewRounds": 5,
            "fixMode": "levels",
            "fix": ["warning"],
            "commit": false,
            "onQuestion": "pause",
            "afterLast": "run-finalize",
            "quickCheck": "npm test",
            "retryOnce": false,
            "silenceMinutes": 45,
            "notifyKind": "google-chat",
            "notifyUrl": "https://example.com/hook",
            "notifyParam": "text",
            "notifyPhases": true,
            "phaseStrength": true,
            "strengths": { "specs/lunch": [{ "n": 2, "name": "P2", "strength": "thrifty" }] },
        });
        let read: LoopSetup = serde_json::from_value(full.clone()).unwrap();
        assert_eq!(serde_json::to_value(read).unwrap(), full);
    }

    // ------------------------------------------------ the host's options
    //
    // What a host program in the library (XSI) may set on one running loop:
    // nothing by default, so the pinned tests above hold unchanged.

    mod host_options {
        use super::*;

        /// The marker the tests put in the host's line.
        const LINE: &str = "XSI-LINE-3f9: keep the change small";

        /// What the judge says when a failed report's own review left findings.
        fn findings_words(left: &str) -> String {
            format!("the review left findings it had to fix ({left}). The agent said: Built it")
        }

        /// A loop on a fresh throwaway repo with Smart pick, best guess and no
        /// extra review rounds, the way XSI runs one, and one phase left.
        fn host_loop(name: &str, warnings_go_on: bool) -> (Ctx, PathBuf, PathBuf) {
            let repo = throwaway_repo(name);
            let (ctx, home) = running_loop(&repo, Limits::default());
            {
                let mut guard = lock(&ctx.slot);
                let rec = guard.as_mut().unwrap();
                rec.setup = LoopSetup {
                    review_rounds: 0,
                    ..LoopSetup::default()
                };
                rec.host.warnings_go_on = warnings_go_on;
                rec.phases = vec![phase(2)];
            }
            (ctx, repo, home)
        }

        /// Keep every event the loop emits.
        fn record_events(ctx: &mut Ctx) -> Arc<Mutex<Vec<LoopStateEvent>>> {
            let events = Arc::new(Mutex::new(Vec::new()));
            let kept = Arc::clone(&events);
            ctx.hooks = Arc::new(Hooks {
                emit: Box::new(move |event| lock(&kept).push(event)),
                attention: Box::new(|| {}),
            });
            events
        }

        /// A whole Smart pick report, every field the console asks for.
        fn full_report(phase: u32) -> Value {
            json!({
                "phase": phase,
                "result": "passed",
                "reason": null,
                "summary": "Built it",
                "subject": "Add the driver",
                "tests": { "ran": true, "passed": true, "summary": "4 pass" },
                "review": {
                    "ran": true, "recheck": true,
                    "left": { "critical": 0, "warning": 0, "suggestion": 0 },
                    "triage": { "ran": true, "skipped": [] },
                    "fixed": [], "unfixed": [],
                },
                "tasks": { "blocked": [], "assumed": [] },
                "conflicts": [],
                "decisions": [],
            })
        }

        /// A failed report that left `warnings` Warnings (and `critical`
        /// Criticals) unfixed, each named in its list.
        fn left_report(phase: u32, critical: u32, warnings: u32) -> Value {
            let mut report = full_report(phase);
            report["result"] = json!("failed");
            report["reason"] = json!("findings");
            report["nextStep"] = json!("Read the leftover findings in work.txt");
            report["review"]["left"] =
                json!({ "critical": critical, "warning": warnings, "suggestion": 0 });
            let mut unfixed = Vec::new();
            for i in 0..critical {
                unfixed.push(json!({ "level": "critical", "title": format!("Guard the input {i}"), "file": "work.txt" }));
            }
            for i in 0..warnings {
                unfixed.push(json!({ "level": "warning", "title": format!("Close the handle {i}"), "file": "work.txt" }));
            }
            report["review"]["unfixed"] = json!(unfixed);
            report
        }

        /// The problems the console's own rules (`loopOutcomeProblems` in
        /// patches.mjs) find in `report` under this setup's `loopExpect`: a
        /// report the console would refuse never reaches the driver.
        fn console_problems(report: &Value, setup: &LoopSetup) -> Vec<String> {
            let patches = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../src/web-console/patches.mjs")
                .canonicalize()
                .expect("patches.mjs");
            let path = patches.to_string_lossy().replace('\\', "/");
            let path = path.trim_start_matches("//?/").trim_start_matches('/');
            let url = format!("file:///{path}");
            let script = format!(
                "import({url:?}).then((m) => {{ const [o, e] = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(m.loopOutcomeProblems(o, e))); }})"
            );
            let input = json!([report, expect_patch(setup)["loopExpect"]]).to_string();
            let out = std::process::Command::new("node")
                .args(["-e", &script, &input])
                .output()
                .expect("run node");
            assert!(
                out.status.success(),
                "node failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            serde_json::from_slice(&out.stdout).expect("a list of problems")
        }

        /// Post `report` as the phase's agent would: it must pass the console's
        /// own checks first.
        fn report_through_console(ctx: &Ctx, home: &Path, report: Value) {
            let setup = lock(&ctx.slot).as_ref().unwrap().setup.clone();
            assert_eq!(
                console_problems(&report, &setup),
                Vec::<String>::new(),
                "the console would refuse {report}"
            );
            write_session(home, json!({ "loopOutcome": report }));
        }

        fn ended_detail(events: &Arc<Mutex<Vec<LoopStateEvent>>>) -> LoopEnded {
            lock(events)
                .iter()
                .rev()
                .find_map(|e| e.ended.clone())
                .expect("a last event with its detail")
        }

        // -------------------------------------------- with nothing set

        #[test]
        fn a_new_record_holds_nothing_and_the_running_events_json_is_unchanged() {
            let rec = record("specs/lunch", vec![phase(2), phase(3)]);
            assert_eq!(rec.host, HostOptions::default());
            assert_eq!(rec.host.prompt_line, None);
            assert!(!rec.host.warnings_go_on);
            assert!(rec.warnings_left.is_empty());
            let mut json = serde_json::to_value(state_event(&rec)).unwrap();
            assert!(json["startedAtMs"].is_u64());
            json["startedAtMs"] = json!(0);
            assert_eq!(
                json,
                json!({
                    "running": true, "specName": "lunch", "phase": 2, "phases": 3,
                    "phaseName": "P2", "previousPhase": null, "previousCommitted": false,
                    "phaseRetried": false, "step": "Starting", "startedAtMs": 0,
                    "retriesUsed": 0, "stopAfterPhase": false, "stopping": false,
                    "canStopAfter": true, "strength": null, "model": null, "effort": null,
                    "kind": "phases", "round": 0, "rounds": 0, "roundCounts": [],
                    "stopAfterRound": false, "afterRounds": "",
                })
            );
            // The plain last event says nothing more than before either.
            let ended = serde_json::to_value(LoopStateEvent::ended()).unwrap();
            assert!(ended.get("ended").is_none(), "{ended}");
            assert_eq!(ended["running"], false);
        }

        #[test]
        fn the_saved_setup_never_holds_the_hosts_options() {
            let json = serde_json::to_value(LoopSetup::default()).unwrap();
            for name in [
                "host",
                "promptLine",
                "prompt_line",
                "warningsGoOn",
                "warnings_go_on",
            ] {
                assert!(json.get(name).is_none(), "{name} in {json}");
            }
            // A loop-setup.json that holds them anyway sets nothing.
            let dir =
                std::env::temp_dir().join(format!("plan2code-host-setup-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let project = dir.join("project");
            let file = dir.join("loop-setup.json");
            let mut entry = json.clone();
            entry["promptLine"] = json!(LINE);
            entry["warningsGoOn"] = json!(true);
            entry["host"] = json!({ "promptLine": LINE, "warningsGoOn": true });
            let mut projects = serde_json::Map::new();
            projects.insert(fold_key(&project), entry);
            std::fs::write(
                &file,
                json!({ "schema": 1, "projects": projects }).to_string(),
            )
            .unwrap();
            let setup = read_setup_from(&file, &project).unwrap();
            assert_eq!(serde_json::to_value(&setup).unwrap(), json);
            let rec = RunningRecord::new(project, "specs/lunch".into(), setup, vec![phase(2)]);
            assert_eq!(rec.host, HostOptions::default());
            let _ = std::fs::remove_dir_all(&dir);
        }

        // ------------------------------------------------ the extra line

        #[test]
        fn the_line_goes_after_one_blank_line_only_when_it_is_set() {
            let prompt =
                "/plan2code-3-implement specs/lunch/overview.md --web --loop --phase 2".to_string();
            assert_eq!(with_prompt_line(prompt.clone(), None), prompt);
            assert_eq!(with_prompt_line(prompt.clone(), Some("")), prompt);
            assert_eq!(
                with_prompt_line(prompt.clone(), Some(LINE)),
                format!("{prompt}\n\n{LINE}")
            );
        }

        #[test]
        fn begin_refuses_a_line_with_a_break_or_over_500_characters() {
            let with = |line: &str| HostOptions {
                prompt_line: Some(line.to_string()),
                warnings_go_on: false,
                library_host: false,
            };
            assert_eq!(prompt_line_problem(&HostOptions::default()), None);
            assert_eq!(prompt_line_problem(&with(&"a".repeat(500))), None);
            assert_eq!(
                prompt_line_problem(&with(&"\u{e9}".repeat(500))),
                None,
                "characters, not bytes"
            );
            assert_eq!(
                prompt_line_problem(&with(&"a".repeat(501))),
                Some(
                    "The extra prompt line is 501 characters long; at most 500 are allowed".into()
                )
            );
            for broken in ["one\ntwo", "one\r\ntwo", "one\rtwo"] {
                assert_eq!(
                    prompt_line_problem(&with(broken)),
                    Some("The extra prompt line must be one line: it holds a line break".into()),
                    "{broken:?}"
                );
            }
            // begin() says so before it starts or stores anything.
            let dir =
                std::env::temp_dir().join(format!("plan2code-host-begin-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let (agent, _) = fake_agent_manager(&dir);
            let slot: LoopSlot = Arc::new(Mutex::new(None));
            for (line, why) in [
                (
                    "one\ntwo".to_string(),
                    "The extra prompt line must be one line: it holds a line break",
                ),
                (
                    "a".repeat(501),
                    "The extra prompt line is 501 characters long; at most 500 are allowed",
                ),
            ] {
                let mut rec = record("specs/lunch", vec![phase(2)]);
                rec.host = with(&line);
                let hooks = Hooks {
                    emit: Box::new(|_| panic!("nothing is told for a refused start")),
                    attention: Box::new(|| {}),
                };
                assert_eq!(
                    begin(&slot, Arc::clone(&agent), rec, fake_agent_launch(), hooks),
                    Err(why.to_string())
                );
                assert!(lock(&slot).is_none(), "no loop was stored");
            }
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn the_line_ends_each_phase_prompt_and_each_round_prompt_once() {
            if !harness_ready("host line in every prompt") {
                return;
            }
            let repo = throwaway_repo("host-line-prompts");
            let (ctx, home, seen) = running_loop_seen(&repo, quick_limits());
            lock(&ctx.slot).as_mut().unwrap().host.prompt_line = Some(LINE.to_string());
            // Wide, so the terminal never wraps a long prompt.
            ctx.agent.resize(2000, 40).unwrap();
            start_phase(&ctx, 0).unwrap();
            wait_for_generations(&seen, 1);
            lock(&ctx.slot).as_mut().unwrap().sid = Some("s1".into());
            finish_phase_tasks(&repo, 2);
            std::fs::write(repo.join("work.txt"), "phase work\n").unwrap();
            write_session(&home, json!({ "loopOutcome": findings_report(2) }));
            let player = play_rounds_heard(
                &ctx,
                &seen,
                vec![
                    (1, "reviewer", round_json(1, "reviewer", 0, 1)),
                    (1, "fixer", round_json(1, "fixer", 0, 1)),
                    (2, "reviewer", round_json(2, "reviewer", 0, 0)),
                ],
            );
            assert!(tick(&ctx), "the clean round 2 lets the phase pass");
            player.join().unwrap();
            // The four of this phase, then the next phase's start.
            wait_for_generations(&seen, 5);
            let rounds = ctx
                .home
                .join("loop-phase-rounds")
                .join(format!("{}-phase-2", ctx.run_id))
                .display()
                .to_string();
            // Each start's text, from its ARGS to the next start's.
            let output = plain_output(&seen);
            let starts: Vec<&str> = output.split("ARGS ").skip(1).collect();
            assert_eq!(starts.len(), 5, "{output}");
            let heads: Vec<String> = starts
                .iter()
                .map(|text| {
                    assert_eq!(text.matches(LINE).count(), 1, "the line once in {text:?}");
                    let head = text.split(LINE).next().unwrap();
                    head.split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .replace('"', "")
                        .replace(&rounds, "<rounds>")
                        .replace('\\', "/")
                })
                .collect();
            assert_eq!(
                heads,
                [
                    "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 2 --fix critical,warning,suggestion",
                    "/plan2code-review --web --loop --round 1 --role reviewer --scope-file <rounds>/round-1-reviewer-t0/scope.md",
                    "/plan2code-review --web --loop --round 1 --role fixer --scope-file <rounds>/round-1-fixer-t0/scope.md",
                    "/plan2code-review --web --loop --round 2 --role reviewer --scope-file <rounds>/round-2-reviewer-t0/scope.md",
                    "/plan2code-3-implement-review specs/lunch/overview.md --web --loop --phase 3 --fix critical,warning,suggestion",
                ]
            );
            end_the_test(&ctx);
        }

        // ------------------------------------------------ the Warning rule

        fn verdict_of(
            report: &Value,
            status: &Value,
            setup: &LoopSetup,
            on: bool,
        ) -> (Verdict, Vec<String>) {
            let outcome: Outcome = serde_json::from_value(report.clone()).unwrap();
            let host = HostOptions {
                prompt_line: None,
                warnings_go_on: on,
                library_host: false,
            };
            judge_for_host(&outcome, status, setup, &host)
        }

        #[test]
        fn the_rule_lets_only_leftover_warnings_go_on_and_judge_outcome_keeps_its_answers() {
            let smart = LoopSetup {
                review_rounds: 0,
                ..LoopSetup::default()
            };
            let clean = status(4, 0, 0, 0);
            let texts = vec![
                "Warning left: Close the handle 0 (work.txt)".to_string(),
                "Warning left: Close the handle 1 (work.txt)".to_string(),
            ];
            let two = left_report(2, 0, 2);

            // Off: exactly judge_outcome's answer.
            let off = verdict_of(&two, &clean, &smart, false);
            assert_eq!(off, (Verdict::Refuse(findings_words("2 Warning")), vec![]));
            let outcome: Outcome = serde_json::from_value(two.clone()).unwrap();
            assert_eq!(off.0, judge_outcome(&outcome, &clean, &smart));

            // On: a failed report whose only leftovers are Warnings goes on.
            assert_eq!(
                verdict_of(&two, &clean, &smart, true),
                (
                    Verdict::Approve {
                        warnings: texts.clone()
                    },
                    texts.clone()
                )
            );
            // A passed report with a leftover Warning too (the console refuses
            // one under a loop that fixes Warnings, so only the judge sees it).
            let mut passed = full_report(2);
            passed["review"] = two["review"].clone();
            assert_eq!(
                verdict_of(&passed, &clean, &smart, true),
                (
                    Verdict::Approve {
                        warnings: texts.clone()
                    },
                    texts.clone()
                )
            );
            // A count above the list is a plain line each; Suggestions follow.
            let mut more = two.clone();
            more["review"]["left"] = json!({ "critical": 0, "warning": 3, "suggestion": 1 });
            let (verdict, let_go) = verdict_of(&more, &clean, &smart, true);
            let mut three = texts.clone();
            three.push("Warning left: not named in the report".into());
            assert_eq!(let_go, three);
            let mut shown = three.clone();
            shown.push("1 Suggestion left unfixed".into());
            assert_eq!(verdict, Verdict::Approve { warnings: shown });

            // Everything else still refuses, in judge_outcome's words.
            let refused = |report: &Value, status: &Value, why: &str| {
                assert_eq!(
                    verdict_of(report, status, &smart, true),
                    (Verdict::Refuse(why.to_string()), vec![]),
                    "{report}"
                );
            };
            refused(
                &left_report(2, 1, 1),
                &clean,
                &findings_words("1 Critical / 1 Warning"),
            );
            let mut critical_passed = full_report(2);
            critical_passed["review"] = left_report(2, 1, 1)["review"].clone();
            refused(
                &critical_passed,
                &clean,
                "1 Critical / 1 Warning left after the re-check",
            );
            let mut failing = two.clone();
            failing["tests"] = json!({ "ran": true, "passed": false, "summary": "1 fails" });
            refused(&failing, &clean, &findings_words("2 Warning"));
            let mut tests_failed = two.clone();
            tests_failed["reason"] = json!("tests");
            refused(
                &tests_failed,
                &clean,
                "its tests failed. The agent said: Built it",
            );
            let mut no_tests = two.clone();
            no_tests["tests"] = Value::Null;
            refused(&no_tests, &clean, &findings_words("2 Warning"));
            let mut conflict = two.clone();
            conflict["conflicts"] = json!(["The spec names a file that is gone"]);
            refused(&conflict, &clean, &findings_words("2 Warning"));
            refused(&two, &status(3, 1, 1, 0), &findings_words("2 Warning"));
            refused(&two, &status(3, 0, 1, 0), &findings_words("2 Warning"));
            refused(
                &passed,
                &status(3, 0, 1, 0),
                "the spec disagrees: 0 blocked, 1 still open",
            );
            let mut skipped = two.clone();
            skipped["review"]["triage"]["skipped"] = json!([
                { "level": "critical", "title": "Guard the input", "file": "work.txt", "reason": "Out of scope" }
            ]);
            refused(&skipped, &clean, &findings_words("2 Warning"));
            let mut skipped_passed = passed.clone();
            skipped_passed["review"]["triage"] = skipped["review"]["triage"].clone();
            refused(&skipped_passed, &clean, "1 Critical skipped by the triage");
            let mut no_review = two.clone();
            no_review["review"]["ran"] = json!(false);
            refused(&no_review, &clean, &findings_words("2 Warning"));
            // An approval needs no rule.
            assert_eq!(
                verdict_of(&full_report(2), &clean, &smart, true),
                (Verdict::Approve { warnings: vec![] }, vec![])
            );
        }

        #[test]
        fn with_the_rule_on_a_phase_left_with_warnings_commits_and_says_so_at_the_end() {
            if !harness_ready("warning rule passes") {
                return;
            }
            let (mut ctx, repo, home) = host_loop("host-warnings-pass", true);
            let posts = record_posts(&mut ctx);
            let events = record_events(&mut ctx);
            finish_phase_tasks(&repo, 2);
            std::fs::write(repo.join("work.txt"), "phase work\n").unwrap();
            report_through_console(&ctx, &home, left_report(2, 0, 2));
            assert!(!tick(&ctx), "the last phase ends the loop");
            assert_eq!(
                last_commit(&repo),
                (
                    "specs/lunch/overview.md\nspecs/lunch/phase-2.md\nwork.txt".to_string(),
                    "Add the driver\n\nAI Assisted".to_string()
                )
            );
            let texts = vec![
                "Warning left: Close the handle 0 (work.txt)".to_string(),
                "Warning left: Close the handle 1 (work.txt)".to_string(),
            ];
            // The phase's report entry carries them as today's warnings: the
            // finished build's summary shows them under the phase.
            let summary = std::fs::read_dir(repo.join("specs/lunch"))
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| {
                    p.file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with("LOOP-SUMMARY-")
                })
                .expect("a summary");
            let summary = std::fs::read_to_string(summary).unwrap();
            for text in &texts {
                assert!(summary.contains(text.as_str()), "{text} in {summary}");
            }
            let detail = ended_detail(&events);
            assert_eq!(
                detail,
                LoopEnded {
                    kind: EndKind::Finished,
                    cause: None,
                    phase: 2,
                    line: "The 1 phase is built".into(),
                    warnings: vec![PhaseWarnings {
                        phase: 2,
                        warnings: texts.clone()
                    }],
                    sid: Some("s1".into()),
                }
            );
            assert_eq!(
                serde_json::to_value(&detail).unwrap(),
                json!({
                    "kind": "finished", "phase": 2, "line": "The 1 phase is built",
                    "warnings": [{ "phase": 2, "warnings": texts }],
                    "sid": "s1",
                })
            );
            assert_eq!(end_patches(&posts).len(), 1);
            end_the_test(&ctx);
        }

        /// One case the rule must still refuse, run as a real phase: nothing is
        /// committed and the end says why.
        fn refused_case(
            name: &str,
            on: bool,
            report: Value,
            prepare: impl FnOnce(&Path),
            line: &str,
        ) {
            let (mut ctx, repo, home) = host_loop(name, on);
            let _posts = record_posts(&mut ctx);
            let events = record_events(&mut ctx);
            let head = git_in(&repo, &["rev-parse", "HEAD"]);
            finish_phase_tasks(&repo, 2);
            prepare(&repo);
            std::fs::write(repo.join("work.txt"), "phase work\n").unwrap();
            report_through_console(&ctx, &home, report);
            assert!(!tick(&ctx), "{name}: the phase stops");
            assert_eq!(
                git_in(&repo, &["rev-parse", "HEAD"]),
                head,
                "{name}: no commit"
            );
            assert_eq!(
                ended_detail(&events),
                LoopEnded {
                    kind: EndKind::Stopped,
                    cause: Some("refused"),
                    phase: 2,
                    line: line.to_string(),
                    warnings: vec![],
                    sid: Some("s1".into()),
                },
                "{name}"
            );
            assert_eq!(last_entry_saved(&home, &repo).line, line, "{name}");
            end_the_test(&ctx);
        }

        /// Rewrite Task 2.2's mark in the throwaway phase file.
        fn mark_task(repo: &Path, mark: &str) {
            let file = repo.join("specs/lunch/phase-2.md");
            let text = std::fs::read_to_string(&file).unwrap();
            std::fs::write(
                &file,
                text.replace("- [x] **Task 2.2:**", &format!("- {mark} **Task 2.2:**")),
            )
            .unwrap();
        }

        #[test]
        fn with_the_rule_on_a_critical_failed_tests_or_open_work_still_refuse() {
            if !harness_ready("warning rule refuses") {
                return;
            }
            let stopped = |left: &str| format!("Phase 2 stopped: {}", findings_words(left));
            refused_case(
                "host-rule-off",
                false,
                left_report(2, 0, 1),
                |_| {},
                &stopped("1 Warning"),
            );
            refused_case(
                "host-critical",
                true,
                left_report(2, 1, 1),
                |_| {},
                &stopped("1 Critical / 1 Warning"),
            );
            let mut failing = left_report(2, 0, 1);
            failing["tests"] = json!({ "ran": true, "passed": false, "summary": "1 fails" });
            refused_case(
                "host-tests-failing",
                true,
                failing,
                |_| {},
                &stopped("1 Warning"),
            );
            let mut tests = left_report(2, 0, 1);
            tests["reason"] = json!("tests");
            tests["tests"] = json!({ "ran": true, "passed": false, "summary": "1 fails" });
            refused_case(
                "host-tests-reason",
                true,
                tests,
                |_| {},
                "Phase 2 stopped: its tests failed. The agent said: Built it",
            );
            refused_case(
                "host-blocked",
                true,
                left_report(2, 0, 1),
                |repo| mark_task(repo, "[!]"),
                &stopped("1 Warning"),
            );
            refused_case(
                "host-open",
                true,
                left_report(2, 0, 1),
                |repo| mark_task(repo, "[ ]"),
                &stopped("1 Warning"),
            );
            let mut skipped = left_report(2, 0, 1);
            skipped["review"]["triage"]["skipped"] = json!([
                { "level": "critical", "title": "Guard the input", "file": "work.txt", "reason": "Out of scope" }
            ]);
            refused_case("host-skipped", true, skipped, |_| {}, &stopped("1 Warning"));
        }
    }

    // ---------------------------------------- the push and wait for checks

    /// Real git against a bare remote, the stand-in host tool, and a test clock.
    mod push_and_wait {
        use super::*;

        const WORKFLOW: &str = "push and check, start app.yml, jobs: app";
        const RUN: &str = "https://github.com/acme/lunch/actions/runs/7";
        const PR: &str =
            r#"{"number":34,"url":"https://github.com/acme/lunch/pull/34","state":"OPEN"}"#;

        struct Scene {
            ctx: Ctx,
            home: PathBuf,
            repo: PathBuf,
            bare: PathBuf,
            script: PathBuf,
            posts: PathBuf,
        }

        fn say(words: &[&str], exit: i32, stdout: &str) -> Value {
            json!({ "match": words, "exit": exit, "stdout": stdout })
        }

        fn times(mut call: Value, times: u32) -> Value {
            call["times"] = json!(times);
            call
        }

        fn run_with(jobs: &[(&str, &str)]) -> String {
            let jobs: Vec<Value> = jobs
                .iter()
                .map(|(name, conclusion)| json!({ "name": name, "conclusion": conclusion }))
                .collect();
            let status = if jobs.iter().any(|j| j["conclusion"] == "") {
                "in_progress"
            } else {
                "completed"
            };
            json!({ "url": RUN, "status": status, "conclusion": "", "jobs": jobs }).to_string()
        }

        fn started() -> Value {
            say(&["workflow", "run", "app.yml"], 0, &format!("{RUN}\n"))
        }

        fn viewed(jobs: &[(&str, &str)]) -> Value {
            say(&["run", "view", "7"], 0, &run_with(jobs))
        }

        /// A loop whose Phase 2 was just approved with its last task left for
        /// the app: committed, and the wait about to begin.
        fn scene(name: &str, line: &str, on_remote: bool, calls: &[Value]) -> Scene {
            let repo = throwaway_repo(&format!("checks-{name}"));
            git_in(&repo, &["checkout", "-q", "-b", "feature/x"]);
            let bare = bare_remote(&repo);
            if on_remote {
                git_in(&repo, &["push", "-q", "origin", "feature/x"]);
            }
            let (mut ctx, home) = running_loop(&repo, Limits::default());
            let posts = record_posts(&mut ctx);
            {
                let mut guard = lock(&ctx.slot);
                let setup = &mut guard.as_mut().unwrap().setup;
                setup.push_checks = true;
                setup.checks_minutes = 60;
            }
            let file = repo.join("specs/lunch/phase-2.md");
            let text = std::fs::read_to_string(&file)
                .unwrap()
                .replace("- [ ] **Task 2.1", "- [x] **Task 2.1")
                .replace("Second\n", &format!("Second\n  - Loop: {line}\n"));
            std::fs::write(&file, text).unwrap();
            let mut report = good_report(2);
            report["tasks"]["forLoop"] =
                json!(loop_line::open_loop_ids(&std::fs::read_to_string(&file).unwrap()).unwrap());
            write_session(&home, json!({ "loopOutcome": report }));
            let script = repo.parent().unwrap().join("host.json");
            let scene = Scene {
                ctx,
                home,
                repo,
                bare,
                script,
                posts,
            };
            scene.answer(calls);
            assert!(tick(&scene.ctx), "the wait begins");
            {
                let mut guard = lock(&scene.ctx.slot);
                let rec = guard.as_mut().unwrap();
                assert_eq!(rec.step, Step::Checks);
                assert_eq!(rec.current, 0, "no next phase yet");
                rec.check_wait.as_mut().unwrap().entry = Some(fake_host_entry(&scene.script));
            }
            assert_eq!(scene.subject(), "Add the driver");
            assert_eq!(spec_status(&scene.repo)["phases"][0]["marker"], "/");
            scene
        }

        impl Scene {
            fn answer(&self, calls: &[Value]) {
                let log = self.script.with_extension("log");
                let script = json!({ "log": log, "calls": calls });
                std::fs::write(&self.script, script.to_string()).unwrap();
            }

            fn subject(&self) -> String {
                git_in(&self.repo, &["log", "-1", "--format=%s"])
            }

            /// Look every 15 seconds of the test clock until the wait is over:
            /// whether the loop goes on, and after how many seconds.
            fn play(&self) -> (bool, u64) {
                let start = Instant::now();
                for look in 0..400 {
                    let Some(snap) = take_snapshot(&self.ctx) else {
                        panic!("the loop ended by itself");
                    };
                    let now = start + Duration::from_secs(look * 15);
                    match checks_tick(&self.ctx, &snap, now) {
                        Some(true) if lock(&self.ctx.slot).as_ref().unwrap().current == 0 => {}
                        Some(goes_on) => return (goes_on, look * 15),
                        None => panic!("no wait under way"),
                    }
                }
                panic!("the wait never ended");
            }

            /// Play to a stop, and check what holds after any of them: nothing
            /// ticked, no next phase, the end told with this heading and button.
            fn stops(&self, reason: &str, recommend: &str) -> u64 {
                let (goes_on, seconds) = self.play();
                assert!(!goes_on);
                assert!(!is_running(&self.ctx.slot));
                let ends = end_patches(&self.posts);
                let end = &ends.last().unwrap()["loopEnd"];
                assert_eq!(end["reason"], reason);
                assert_eq!(end["recommend"], recommend);
                assert_eq!(end["phase"], 2);
                let text = self.phase_file();
                assert!(text.contains("- [ ] **Task 2.2"), "{text}");
                assert!(!text.contains("Checks green"), "{text}");
                assert_eq!(spec_status(&self.repo)["phases"][0]["marker"], "/");
                assert_eq!(self.subject(), "Add the driver");
                self.never_forced();
                seconds
            }

            fn line(&self) -> String {
                last_entry_saved(&self.home, &self.repo).line
            }

            fn phase_file(&self) -> String {
                std::fs::read_to_string(self.repo.join("specs/lunch/phase-2.md")).unwrap()
            }

            /// Every call the host tool got.
            fn asked(&self) -> Vec<String> {
                std::fs::read_to_string(self.script.with_extension("log"))
                    .unwrap_or_default()
                    .lines()
                    .map(|line| serde_json::from_str::<Vec<String>>(line).unwrap().join(" "))
                    .collect()
            }

            fn never_forced(&self) {
                for call in self.asked() {
                    for never in ["run rerun", "run cancel", "pr merge", "--force"] {
                        assert!(!call.contains(never), "{call}");
                    }
                }
            }

            fn remote_head(&self) -> Option<String> {
                loop_tools::git_remote_head(&self.repo, "feature/x").unwrap()
            }

            /// Whether the bare remote holds the phase's commit.
            fn was_pushed(&self) -> bool {
                self.remote_head() == loop_tools::git_head_full(&self.repo).ok()
            }

            /// After a green: noted, ticked, marked, committed here only, and on
            /// to Phase 3. Returns the Notes line.
            fn went_green(&self) -> String {
                assert!(self.play().0, "the loop goes on");
                let text = self.phase_file();
                assert!(text.contains("- [x] **Task 2.2"), "{text}");
                assert!(
                    text.contains("Approved by the Implementation Loop"),
                    "{text}"
                );
                assert_eq!(spec_status(&self.repo)["phases"][0]["marker"], "x");
                let (files, message) = last_commit(&self.repo);
                assert_eq!(files, "specs/lunch/overview.md\nspecs/lunch/phase-2.md");
                assert_eq!(
                    message,
                    "Mark phase 2 done after its checks went green\n\nAI Assisted"
                );
                let phase_commit = git_in(&self.repo, &["rev-parse", "HEAD~1"]);
                assert_eq!(
                    self.remote_head(),
                    Some(phase_commit),
                    "the mark stays here"
                );
                {
                    let guard = lock(&self.ctx.slot);
                    let rec = guard.as_ref().unwrap();
                    assert_eq!(rec.current, 1);
                    assert_eq!(rec.phases[0].status, PhaseStatus::Done);
                    assert!(rec.check_wait.is_none());
                }
                self.never_forced();
                let notes = text.lines().find(|l| l.starts_with("- Checks green"));
                let notes = notes.expect("the Notes line").to_string();
                end_the_test(&self.ctx);
                notes
            }
        }

        #[test]
        fn a_push_reaches_the_bare_remote_and_never_the_trunk() {
            if !git_ready("bare remote") {
                return;
            }
            let repo = throwaway_repo("bare-remote");
            let bare = bare_remote(&repo);
            for trunk in ["main", "master"] {
                let run = loop_tools::git_push(&repo, trunk);
                assert!(!run.ok && run.output.contains("never pushes"), "{run:?}");
            }
            git_in(&repo, &["checkout", "-q", "-b", "feature/x"]);
            let head = loop_tools::git_head_full(&repo).unwrap();
            let there = || loop_tools::git_remote_head(&repo, "feature/x").unwrap();
            assert_eq!(there(), None);
            assert_eq!(
                loop_tools::git_unpushed(&repo, "feature/x"),
                Ok(vec![head.clone()])
            );
            // Another branch's name never takes this one's commits.
            assert!(!loop_tools::git_push(&repo, "feature/y").ok);
            // A tag can start a release, so none goes along whatever the settings.
            git_in(&repo, &["config", "push.followTags", "true"]);
            let tag = ["-c", "tag.gpgSign=false", "tag", "-a", "v1", "-m", "One"];
            git_in(&repo, &tag);
            assert!(loop_tools::git_push(&repo, "feature/x").ok);
            assert_eq!(there(), Some(head));
            assert_eq!(loop_tools::git_unpushed(&repo, "feature/x"), Ok(vec![]));
            // A branch whose name only ends the same is another branch.
            assert_eq!(loop_tools::git_remote_head(&repo, "x"), Ok(None));
            git_in(&repo, &["checkout", "-q", "--detach"]);
            let run = loop_tools::git_push(&repo, "feature/x");
            assert!(!run.ok && run.output.contains("detached"), "{run:?}");
            assert_eq!(
                git_in(&bare, &["for-each-ref", "--format=%(refname)"]),
                "refs/heads/feature/x"
            );
        }

        #[test]
        fn a_host_tool_that_is_not_there_says_so() {
            let mut entry = fake_host_entry(Path::new("none.json"));
            entry.program = "plan2code-no-such-tool".into();
            let folder = std::env::temp_dir();
            let run = loop_tools::host_run(&folder, &entry, &[], Duration::from_secs(5));
            assert_eq!((run.ok, run.code), (false, None));
            assert_eq!(
                run.output,
                "plan2code-no-such-tool is not installed or not on PATH"
            );
        }

        #[test]
        fn green_with_a_named_workflow_notes_ticks_marks_and_goes_on() {
            if !harness_ready("checks green") {
                return;
            }
            let jobs = [("app (ubuntu-latest)", ""), ("npm test", "")];
            let done = [("app (ubuntu-latest)", "success"), ("npm test", "failure")];
            let scene = scene(
                "green",
                WORKFLOW,
                false,
                &[started(), times(viewed(&jobs), 2), viewed(&done)],
            );
            // Something of the person's own, staged meanwhile, stays theirs.
            std::fs::write(scene.repo.join("mine.txt"), "x").unwrap();
            git_in(&scene.repo, &["add", "mine.txt"]);
            let short = git_in(&scene.repo, &["rev-parse", "HEAD"])[..7].to_string();
            let notes = scene.went_green();
            assert!(
                notes.ends_with(&format!(
                    ": {RUN} · hand start app.yml · feature/x @ {short} · ubuntu green (app) · also seen: npm test red"
                )),
                "{notes}"
            );
            assert_eq!(
                git_in(&scene.repo, &["diff", "--cached", "--name-only"]),
                "mine.txt"
            );
            let entries = loop_report::load(&scene.home, &scene.repo, "specs/lunch")
                .unwrap()
                .entries;
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].result, EntryResult::Passed);
        }

        #[test]
        fn green_on_pull_request_checks() {
            if !harness_ready("checks green pr") {
                return;
            }
            let link = format!("{RUN}/job/8");
            let checks = json!([
                { "name": "app (windows-latest)", "bucket": "pass", "link": link },
                { "name": "docs", "bucket": "skipping", "link": link },
            ]);
            let scene = scene(
                "green-pr",
                "push and check",
                true,
                &[
                    say(&["pr", "view", "feature/x"], 0, PR),
                    say(&["pr", "checks", "34"], 0, &checks.to_string()),
                ],
            );
            let notes = scene.went_green();
            assert!(notes.contains(&format!("{RUN} · PR #34 · ")), "{notes}");
            assert!(notes.ends_with("windows green"), "{notes}");
        }

        #[test]
        fn a_spec_git_ignores_is_marked_with_no_commit() {
            if !harness_ready("checks ignored spec") {
                return;
            }
            let done = [("app", "success")];
            let scene = scene("ignored", WORKFLOW, false, &[started(), viewed(&done)]);
            git_in(&scene.repo, &["rm", "-r", "-q", "--cached", "specs"]);
            std::fs::write(scene.repo.join(".gitignore"), "specs/\n").unwrap();
            git_in(&scene.repo, &["add", "-A"]);
            git_in(&scene.repo, &["commit", "-q", "-m", "Keep specs here"]);
            assert!(scene.play().0);
            assert_eq!(scene.subject(), "Keep specs here");
            assert_eq!(spec_status(&scene.repo)["phases"][0]["marker"], "x");
            assert!(scene.phase_file().contains("Checks green"));
            end_the_test(&scene.ctx);
        }

        #[test]
        fn a_refused_mark_commit_puts_the_spec_back_and_stops() {
            if !harness_ready("checks refused mark") {
                return;
            }
            let done = [("app", "success")];
            let scene = scene("refused-mark", WORKFLOW, false, &[started(), viewed(&done)]);
            let before = scene.phase_file();
            add_failing_hook(&scene.repo, "hook says no");
            scene.stops(
                "Phase 2 stopped on a problem the loop cannot fix by itself.",
                "fix",
            );
            assert!(scene.line().contains("hook says no"), "{}", scene.line());
            assert_eq!(scene.phase_file(), before);
            assert_eq!(git_in(&scene.repo, &["status", "--porcelain"]), "");
        }

        #[test]
        fn another_branch_checked_out_during_the_wait_gets_nothing() {
            if !harness_ready("checks branch switch") {
                return;
            }
            let done = [("app", "success")];
            let scene = scene("switched", WORKFLOW, false, &[started(), viewed(&done)]);
            git_in(&scene.repo, &["checkout", "-q", "-b", "other"]);
            // The push checks the branch too, so it is over before the switch.
            git_in(&scene.repo, &["checkout", "-q", "feature/x"]);
            let snap = take_snapshot(&scene.ctx).unwrap();
            let start = Instant::now();
            for look in 0..3 {
                let now = start + Duration::from_secs(look * 15);
                assert_eq!(checks_tick(&scene.ctx, &snap, now), Some(true));
            }
            assert!(scene.was_pushed());
            git_in(&scene.repo, &["checkout", "-q", "other"]);
            scene.stops(
                "Phase 2 stopped on a problem the loop cannot fix by itself.",
                "fix",
            );
            let line = scene.line();
            assert!(line.contains("is on other now, not feature/x"), "{line}");
            assert_eq!(git_in(&scene.repo, &["status", "--porcelain"]), "");
        }

        #[test]
        fn a_second_task_with_no_pull_request_says_the_phase_is_pushed() {
            if !harness_ready("checks second task no pr") {
                return;
            }
            let mut none = say(&["pr", "view"], 1, "");
            none["stderr"] = json!("no pull requests found for branch \"feature/x\"");
            let scene = scene(
                "second-no-pr",
                &format!("{WORKFLOW}\n- [ ] **Task 2.3:** Third\n  - Loop: push and check"),
                false,
                &[started(), viewed(&[("app", "success")]), none],
            );
            assert!(!scene.play().0);
            let ends = end_patches(&scene.posts);
            assert_eq!(
                ends[0]["loopEnd"]["reason"],
                "Phase 2 is built and pushed, but its branch has no open pull request."
            );
            assert!(scene.line().contains("is pushed"), "{}", scene.line());
            let text = scene.phase_file();
            assert!(text.contains("- [x] **Task 2.2"), "{text}");
            assert!(text.contains("- [ ] **Task 2.3"), "{text}");
        }

        #[test]
        fn two_loop_tasks_wait_one_after_the_other_on_one_push() {
            if !harness_ready("checks two tasks") {
                return;
            }
            let done = [("app", "success")];
            let web = "https://github.com/acme/lunch/actions/runs/8";
            let scene = scene(
                "two",
                &format!("{WORKFLOW}\n- [ ] **Task 2.3:** Third\n  - Loop: push and check, start web.yml"),
                false,
                &[
                    started(),
                    viewed(&done),
                    say(&["workflow", "run", "web.yml"], 0, web),
                    say(&["run", "view", "8"], 0, &run_with(&[("web", "success")])),
                ],
            );
            scene.went_green();
            let text = scene.phase_file();
            assert_eq!(text.matches("- Checks green").count(), 2, "{text}");
            assert!(text.contains("- [x] **Task 2.3"), "{text}");
        }

        #[test]
        fn red_stops_hard_with_the_failed_jobs_unless_the_job_was_not_named() {
            if !harness_ready("checks red") {
                return;
            }
            let red = [("app (ubuntu-latest)", "failure"), ("npm test", "success")];
            let scene = scene("red", WORKFLOW, false, &[started(), viewed(&red)]);
            scene.stops(
                "Phase 2 is built and pushed, but a check failed on GitHub.",
                "fix",
            );
            assert!(scene.was_pushed());
            assert_eq!(
                scene.line(),
                format!("Phase 2's checks failed in app (ubuntu-latest): {RUN}")
            );
            let ends = end_patches(&scene.posts);
            let evidence = ends[0]["docs"][0]["blocks"][0]["md"].as_str().unwrap();
            assert!(evidence.contains("- app (ubuntu-latest)\n"), "{evidence}");
            assert!(evidence.contains(&format!("- {RUN}\n")), "{evidence}");
        }

        #[test]
        fn canceled_and_a_timeout_stop_with_their_own_words() {
            if !harness_ready("checks canceled") {
                return;
            }
            let gone = [("app", "cancelled")];
            let canceled = scene("canceled", WORKFLOW, false, &[started(), viewed(&gone)]);
            canceled.stops(
                "Phase 2 is built and pushed, but its check run was canceled on GitHub.",
                "fix",
            );
            let slow = scene(
                "timeout",
                WORKFLOW,
                false,
                &[started(), viewed(&[("app", "")])],
            );
            let seconds = slow.stops(
                "Phase 2 is built and pushed, but its checks were still running after 60 minutes.",
                "resume",
            );
            assert!((3600..3630).contains(&seconds), "{seconds}");
            assert!(slow.line().ends_with(RUN), "{}", slow.line());
        }

        #[test]
        fn a_tool_that_fails_is_tried_again_for_five_minutes() {
            if !harness_ready("checks retry") {
                return;
            }
            let mut offline = say(&["run", "view"], 1, "");
            offline["stderr"] = json!("dial tcp: no route");
            let done = [("app", "success")];
            let blip = scene(
                "blip",
                WORKFLOW,
                false,
                &[started(), times(offline.clone(), 3), viewed(&done)],
            );
            blip.went_green();
            let down = scene("offline", WORKFLOW, false, &[started(), offline]);
            let seconds = down.stops(
                "Phase 2 is built and pushed, but PROGRAM kept failing."
                    .replace("PROGRAM", &fake_host_path().to_string_lossy())
                    .as_str(),
                "resume",
            );
            assert!((300..=375).contains(&seconds), "{seconds}");
            assert!(down.line().contains("dial tcp") || down.line().ends_with("..."));
        }

        #[test]
        fn signed_out_or_not_installed_stops_at_once() {
            if !harness_ready("checks signed out") {
                return;
            }
            let out = say(&["workflow"], 4, "");
            let signed_out = scene("signed-out", WORKFLOW, false, &[out]);
            let name = fake_host_path().to_string_lossy().into_owned();
            let seconds = signed_out.stops(
                &format!("Phase 2 is built and pushed, but {name} is signed out."),
                "resume",
            );
            assert!(seconds <= 60, "{seconds}");
            let missing = scene("no-tool", "push and check", true, &[]);
            if let Some(rec) = lock(&missing.ctx.slot).as_mut() {
                let wait = rec.check_wait.as_mut().unwrap();
                wait.entry.as_mut().unwrap().program = "plan2code-no-such-tool".into();
            }
            let seconds = missing.stops(
                "Phase 2 is built, but plan2code-no-such-tool is not installed.",
                "resume",
            );
            assert_eq!(seconds, 0);
            assert!(!missing.was_pushed());
        }

        #[test]
        fn a_run_that_never_shows_and_two_that_match_stop_without_a_guess() {
            if !harness_ready("checks find") {
                return;
            }
            let quiet = say(&["workflow"], 0, "Created\n");
            let none = scene(
                "missing-run",
                WORKFLOW,
                false,
                &[quiet.clone(), say(&["run", "list"], 0, "[]")],
            );
            let seconds = none.stops(
                "Phase 2 is built and pushed, but the started run never showed up.",
                "resume",
            );
            assert!((300..=375).contains(&seconds), "{seconds}");
            let starts = none.asked();
            assert_eq!(
                starts.iter().filter(|a| a.starts_with("workflow")).count(),
                1
            );

            let two = scene("two-runs", WORKFLOW, false, &[quiet]);
            let sha = loop_tools::git_head_full(&two.repo).unwrap();
            let run = |id: u32| {
                json!({ "databaseId": id, "url": format!("https://github.com/a/b/actions/runs/{id}"),
                    "headBranch": "feature/x", "headSha": sha, "event": "workflow_dispatch",
                    "createdAt": "2999-01-01T00:00:00Z" })
            };
            let list = json!([run(1), run(2)]).to_string();
            two.answer(&[say(&["workflow"], 0, ""), say(&["run", "list"], 0, &list)]);
            two.stops(
                "Phase 2 is built and pushed, but more than one run matches the one it started.",
                "resume",
            );
        }

        #[test]
        fn a_pull_request_with_no_checks_stops_after_five_minutes() {
            if !harness_ready("checks none") {
                return;
            }
            let mut none = say(&["pr", "checks"], 1, "");
            none["stderr"] = json!("no checks reported on the 'feature/x' branch");
            let scene = scene(
                "no-checks",
                "push and check",
                true,
                &[say(&["pr", "view"], 0, PR), none],
            );
            let seconds = scene.stops(
                "Phase 2 is built and pushed, but no checks started for this commit.",
                "resume",
            );
            assert!((300..=375).contains(&seconds), "{seconds}");
        }

        #[test]
        fn a_moved_remote_refuses_the_push_and_nothing_is_forced() {
            if !harness_ready("checks moved") {
                return;
            }
            let scene = scene("moved", WORKFLOW, true, &[started()]);
            let other = scene.repo.parent().unwrap().join("other");
            let clone = ["clone", "-q", "-b", "feature/x"];
            let args = [scene.bare.to_string_lossy(), other.to_string_lossy()];
            git_in(
                scene.repo.parent().unwrap(),
                &[clone.as_slice(), &[&args[0], &args[1]]].concat(),
            );
            git_in(
                &other,
                &[
                    "-c",
                    "user.name=Else",
                    "-c",
                    "user.email=else@example.com",
                    "commit",
                    "-q",
                    "--allow-empty",
                    "--no-gpg-sign",
                    "-m",
                    "Theirs",
                ],
            );
            git_in(&other, &["push", "-q", "origin", "feature/x"]);
            let theirs = scene.remote_head();
            scene.stops("Phase 2 is built, but its push was refused.", "fix");
            assert!(scene.line().contains("rejected"), "{}", scene.line());
            assert_eq!(scene.remote_head(), theirs);
            assert!(scene.asked().is_empty(), "no workflow was started");
        }

        #[test]
        fn without_a_pull_request_or_a_remote_branch_nothing_is_pushed() {
            if !harness_ready("checks no pr") {
                return;
            }
            let mut none = say(&["pr", "view"], 1, "");
            none["stderr"] = json!("no pull requests found for branch \"feature/x\"");
            let closed = say(&["pr", "view"], 0, &PR.replace("OPEN", "MERGED"));
            for (name, answer) in [("no-pr", none), ("merged-pr", closed)] {
                let scene = scene(name, "push and check", true, &[answer]);
                let seconds = scene.stops(
                    "Phase 2 is built, but its branch has no open pull request.",
                    "fix",
                );
                assert_eq!(seconds, 0);
                assert!(!scene.was_pushed());
            }
            let fresh = scene("no-branch", "push and check", false, &[]);
            fresh.stops(
                "Phase 2 is built, but its branch is not on the remote yet.",
                "fix",
            );
            assert_eq!(fresh.remote_head(), None);
        }

        #[test]
        fn on_main_nothing_is_pushed() {
            if !harness_ready("checks main") {
                return;
            }
            let scene = scene("main", WORKFLOW, false, &[started()]);
            git_in(&scene.repo, &["checkout", "-q", "-B", "main"]);
            if let Some(rec) = lock(&scene.ctx.slot).as_mut() {
                rec.check_wait.as_mut().unwrap().branch = "main".into();
            }
            scene.stops("Phase 2 is built, but its push was refused.", "fix");
            assert_eq!(
                scene.line(),
                "Phase 2 was not pushed: the loop never pushes main"
            );
            assert!(scene.asked().is_empty());
            assert_eq!(git_in(&scene.bare, &["for-each-ref"]), "");
        }

        #[test]
        fn silence_never_ends_a_wait_and_stop_now_does() {
            if !harness_ready("checks silence") {
                return;
            }
            let scene = scene(
                "silence",
                WORKFLOW,
                false,
                &[started(), viewed(&[("app", "")])],
            );
            if let Some(rec) = lock(&scene.ctx.slot).as_mut() {
                rec.last_activity = UNIX_EPOCH;
            }
            for _ in 0..4 {
                assert!(tick(&scene.ctx), "an old sign of work means nothing here");
            }
            request_stop_now(&scene.ctx.slot, Some(&scene.ctx.agent), |_| {}).unwrap();
            let asked = scene.asked().len();
            assert!(!tick(&scene.ctx));
            assert!(!is_running(&scene.ctx.slot));
            assert_eq!(scene.asked().len(), asked, "no call after the stop");
        }

        #[test]
        fn without_commits_there_is_nothing_to_push_so_the_phase_is_refused() {
            if !harness_ready("checks no commit") {
                return;
            }
            let repo = throwaway_repo("checks-no-commit");
            let (ctx, home) = running_loop(&repo, Limits::default());
            if let Some(rec) = lock(&ctx.slot).as_mut() {
                rec.setup.push_checks = true;
                rec.setup.commit = false;
            }
            let file = repo.join("specs/lunch/phase-2.md");
            let text = std::fs::read_to_string(&file)
                .unwrap()
                .replace("- [ ] **Task 2.1", "- [x] **Task 2.1")
                .replace("Second\n", "Second\n  - Loop: push and check\n");
            std::fs::write(&file, text).unwrap();
            let mut report = good_report(2);
            report["tasks"]["forLoop"] = json!(["2.2"]);
            write_session(&home, json!({ "loopOutcome": report }));
            assert!(!tick(&ctx));
            assert_eq!(
                last_entry_saved(&home, &repo).line,
                "Phase 2 stopped: Push and wait for checks needs Commit each phase"
            );
            assert_eq!(spec_status(&repo)["phases"][0]["marker"], "/");
        }

        // ------------------------------------ stopping it and picking it up

        impl Scene {
            /// The last entry's checks, as saved.
            fn checks(&self) -> loop_report::ChecksPart {
                let entry = last_entry_saved(&self.home, &self.repo);
                assert_eq!(entry.phase, 2);
                entry.checks.expect("a checks record")
            }

            /// The checks on the entry of Phase 2's pass, as saved.
            fn passed_checks(&self) -> loop_report::ChecksPart {
                let report = loop_report::load(&self.home, &self.repo, "specs/lunch").unwrap();
                let passed = report.passed();
                assert_eq!(passed.len(), 1);
                passed[0].checks.clone().expect("a checks record")
            }

            /// Continue building with the host tool answering `calls` from here
            /// on (its log goes on): whether the wait was picked up, with no
            /// agent, rather than the phase started.
            fn go_on(&mut self, calls: &[Value]) -> bool {
                assert!(!is_running(&self.ctx.slot));
                let used = format!("{}.used", self.script.to_string_lossy());
                let _ = std::fs::remove_file(used);
                self.answer(calls);
                let report = loop_report::load(&self.home, &self.repo, "specs/lunch").unwrap();
                let setup = LoopSetup {
                    push_checks: true,
                    checks_minutes: 60,
                    commit: true,
                    ..setup()
                };
                let bypass = PermissionMode::Bypass;
                let mut rec = prepare_with(
                    &self.repo,
                    "specs/lunch",
                    setup,
                    &report,
                    bypass,
                    true,
                    true,
                )
                .unwrap();
                rec.report = report;
                self.ctx.run_id = rec.run_id;
                *lock(&self.ctx.slot) = Some(rec);
                start_first(&self.ctx).unwrap();
                let mut guard = lock(&self.ctx.slot);
                let rec = guard.as_mut().unwrap();
                assert_eq!(rec.current, 0);
                assert_eq!(rec.phases[0].status, PhaseStatus::Running);
                match rec.check_wait.as_mut() {
                    Some(wait) => {
                        wait.entry = Some(fake_host_entry(&self.script));
                        assert_eq!(rec.step, Step::Checks);
                        assert_eq!(rec.generation, 0, "no agent was started");
                        true
                    }
                    None => {
                        assert_eq!(rec.step, Step::Starting);
                        assert!(rec.generation > 0, "the phase's agent was started");
                        false
                    }
                }
            }

            fn count_of(&self, words: &str) -> usize {
                self.asked().iter().filter(|a| a.starts_with(words)).count()
            }

            fn fix_commit(&self) -> String {
                std::fs::write(self.repo.join("fix.txt"), "fixed\n").unwrap();
                git_in(&self.repo, &["add", "fix.txt"]);
                git_in(&self.repo, &["commit", "-q", "-m", "Fix the test"]);
                git_in(&self.repo, &["rev-parse", "HEAD"])
            }

            /// Look `times` times, every 15 seconds; the wait must go on.
            fn look(&self, times: u64) {
                let start = Instant::now();
                for look in 0..times {
                    let snap = take_snapshot(&self.ctx).unwrap();
                    let now = start + Duration::from_secs(look * 15);
                    assert_eq!(checks_tick(&self.ctx, &snap, now), Some(true));
                }
            }

            fn stop_now(&self) {
                request_stop_now(&self.ctx.slot, Some(&self.ctx.agent), |_| {}).unwrap();
                let asked = self.asked().len();
                assert!(!tick(&self.ctx));
                assert!(!is_running(&self.ctx.slot));
                assert_eq!(self.asked().len(), asked, "no call after the stop");
                self.never_forced();
            }
        }

        fn red_scene(name: &str) -> Scene {
            let red = [("app", "failure")];
            let scene = scene(name, WORKFLOW, false, &[started(), viewed(&red)]);
            scene.stops(
                "Phase 2 is built and pushed, but a check failed on GitHub.",
                "fix",
            );
            assert_eq!(scene.checks().result, ChecksResult::Red);
            assert_eq!(scene.checks().failed_jobs, ["app"]);
            assert_eq!(scene.passed_checks().result, ChecksResult::Red);
            scene
        }

        #[test]
        fn stop_now_during_a_wait_leaves_the_run_and_continue_goes_back_to_it() {
            if !harness_ready("checks stop and continue") {
                return;
            }
            let mut scene = scene(
                "stop-now",
                WORKFLOW,
                false,
                &[started(), viewed(&[("app", "")])],
            );
            scene.look(5);
            assert_eq!(scene.count_of("run view"), 2);
            // Pressed after a look began: read again before the call.
            let snap = take_snapshot(&scene.ctx).unwrap();
            lock(&scene.ctx.slot).as_mut().unwrap().stop_now = true;
            let later = Instant::now() + Duration::from_secs(600);
            assert_eq!(checks_tick(&scene.ctx, &snap, later), Some(false));
            assert_eq!(scene.count_of("run view"), 2, "no call after the stop");
            assert!(!is_running(&scene.ctx.slot));
            let sha = loop_tools::git_head_full(&scene.repo).unwrap();
            let part = scene.checks();
            assert_eq!(part.result, ChecksResult::Stopped);
            // The real clock runs on between the looks on a busy computer.
            assert!((60..70).contains(&part.waited_seconds), "{part:?}");
            assert_eq!(part.branch, "feature/x");
            assert_eq!(part.pushed[0], sha[..7]);
            assert_eq!(part.source, "hand start app.yml");
            assert_eq!(part.run_url, RUN);
            assert_eq!(part.task, "2.2");
            assert_eq!(part.resume.head, sha);
            assert_eq!(part.resume.run_id, Some(7));
            assert!(part.resume.dispatched_at.is_some());
            assert_eq!(part.resume.session.as_deref(), Some("s1"));
            assert_eq!(
                scene.line(),
                format!("Stopped while waiting on Phase 2's checks. Whatever runs on GitHub was left running: {RUN}")
            );
            let end = &end_patches(&scene.posts)[0]["loopEnd"];
            assert_eq!(end["can"], json!(["ask", "resume", "dashboard"]));

            assert!(scene.go_on(&[viewed(&[("app", "success")])]));
            let notes = scene.went_green();
            assert!(notes.contains(RUN), "{notes}");
            assert_eq!(scene.count_of("workflow run"), 1);
            assert_eq!(scene.passed_checks().result, ChecksResult::Green);
        }

        #[test]
        fn a_stop_in_a_wait_picked_up_again_is_told_on_the_same_page() {
            if !harness_ready("checks stop twice") {
                return;
            }
            let running = viewed(&[("app", "")]);
            let mut scene = scene("stop-twice", WORKFLOW, false, &[started(), running.clone()]);
            scene.look(4);
            scene.stop_now();
            assert!(scene.go_on(&[running]));
            scene.look(2);
            scene.stop_now();
            assert_eq!(end_patches(&scene.posts).len(), 2);
            assert_eq!(scene.checks().resume.session.as_deref(), Some("s1"));
            assert_eq!(scene.checks().resume.run_id, Some(7));
        }

        #[test]
        fn stop_after_this_phase_lets_the_wait_finish() {
            if !harness_ready("checks stop after") {
                return;
            }
            let calls = [
                started(),
                times(viewed(&[("app", "")]), 2),
                viewed(&[("app", "success")]),
            ];
            let green = scene("stop-after", WORKFLOW, false, &calls);
            request_stop_after(&green.ctx.slot, true).unwrap();
            assert!(!green.play().0, "the loop stops before Phase 3");
            let text = green.phase_file();
            assert!(text.contains("- [x] **Task 2.2"), "{text}");
            assert!(text.contains("- Checks green"), "{text}");
            assert_eq!(spec_status(&green.repo)["phases"][0]["marker"], "x");
            assert_eq!(green.line(), "Stopped after Phase 2, as asked");
            let end = &end_patches(&green.posts)[0]["loopEnd"];
            assert_eq!(
                end["reason"],
                "Phase 2 is built. The loop stopped there, as you asked."
            );
            assert_eq!(end["phase"], 3);
            assert_eq!(green.passed_checks().result, ChecksResult::Green);

            let red = [started(), viewed(&[("app", "failure")])];
            let red = scene("stop-after-red", WORKFLOW, false, &red);
            request_stop_after(&red.ctx.slot, true).unwrap();
            red.stops(
                "Phase 2 is built and pushed, but a check failed on GitHub.",
                "fix",
            );
        }

        #[test]
        fn continue_after_a_missing_run_looks_again_and_starts_nothing() {
            if !harness_ready("checks find again") {
                return;
            }
            let calls = [say(&["workflow"], 0, ""), say(&["run", "list"], 0, "[]")];
            let mut scene = scene("find-again", WORKFLOW, false, &calls);
            scene.stops(
                "Phase 2 is built and pushed, but the started run never showed up.",
                "resume",
            );
            let part = scene.checks();
            assert_eq!(part.result, ChecksResult::Stopped);
            assert_eq!(part.resume.run_id, None);
            let at = part.resume.dispatched_at.clone().unwrap();
            let sha = part.resume.head.clone();
            let list = json!([{ "databaseId": 7, "url": RUN, "headBranch": "feature/x",
                "headSha": sha, "event": "workflow_dispatch", "createdAt": at }]);
            assert!(scene.go_on(&[
                say(&["run", "list"], 0, &list.to_string()),
                viewed(&[("app", "success")]),
            ]));
            scene.went_green();
            assert_eq!(scene.count_of("workflow run"), 1);
        }

        #[test]
        fn a_hand_start_gh_never_made_is_made_on_continue() {
            if !harness_ready("checks start later") {
                return;
            }
            let calls = [say(&["workflow"], 4, "")];
            let mut scene = scene("start-later", WORKFLOW, false, &calls);
            assert!(!scene.play().0);
            assert_eq!(scene.checks().resume.dispatched_at, None);
            assert!(scene.go_on(&[started(), viewed(&[("app", "success")])]));
            scene.went_green();
        }

        #[test]
        fn continue_starts_the_phase_when_more_than_its_wait_is_open() {
            if !harness_ready("checks other task") {
                return;
            }
            let red_commit = |scene: &Scene| scene.checks().resume.head;
            let mut open = red_scene("other-task");
            let file = open.repo.join("specs/lunch/phase-2.md");
            let before = open.phase_file();
            for mark in ["[ ]", "[!]"] {
                let text = before.replace("- [x] **Task 2.1", &format!("- {mark} **Task 2.1"));
                std::fs::write(&file, text).unwrap();
                assert!(!open.go_on(&[]), "{mark}");
                end_the_test(&open.ctx);
            }
            std::fs::write(&file, &before).unwrap();
            // The remote went back to before the phase's commit.
            let old = format!("{}~1:refs/heads/feature/x", red_commit(&open));
            git_in(&open.repo, &["push", "-q", "--force", "origin", &old]);
            assert!(!open.go_on(&[]), "the remote moved");
            end_the_test(&open.ctx);
        }

        #[test]
        fn a_phase_started_again_only_for_its_push_pushes_the_commit_it_has() {
            if !harness_ready("checks push later") {
                return;
            }
            let mut none = say(&["pr", "view"], 1, "");
            none["stderr"] = json!("no pull requests found for branch \"feature/x\"");
            let mut scene = scene("push-later", "push and check", true, &[none]);
            scene.stops(
                "Phase 2 is built, but its branch has no open pull request.",
                "fix",
            );
            assert_eq!(scene.checks().resume.head, "");
            assert!(scene.checks().pushed.is_empty());
            assert!(!scene.go_on(&[]), "nothing was pushed, so the phase starts");
            // Its agent finds nothing left but the loop's task.
            let mut report = good_report(2);
            report["tasks"]["forLoop"] = json!(["2.2"]);
            write_session(&scene.home, json!({ "loopOutcome": report }));
            if let Some(rec) = lock(&scene.ctx.slot).as_mut() {
                rec.sid = Some("s1".into());
            }
            assert!(tick(&scene.ctx), "the wait begins");
            assert_eq!(scene.subject(), "Add the driver");
            let guard = lock(&scene.ctx.slot);
            let rec = guard.as_ref().unwrap();
            assert_eq!(rec.step, Step::Checks);
            assert!(rec.phases[0].commit.is_some());
            drop(guard);
            end_the_test(&scene.ctx);
        }

        #[test]
        fn continue_after_a_red_pushes_the_fix_and_waits_on_it() {
            if !harness_ready("checks red fixed") {
                return;
            }
            let other = "https://github.com/acme/lunch/actions/runs/8";
            let again = [
                say(&["workflow", "run", "app.yml"], 0, other),
                say(&["run", "view", "8"], 0, &run_with(&[("app", "success")])),
            ];
            // The fix may have been pushed by hand already.
            for by_hand in [false, true] {
                let mut scene = red_scene(&format!("red-fixed-{by_hand}"));
                let fix = scene.fix_commit();
                if by_hand {
                    git_in(&scene.repo, &["push", "-q", "origin", "feature/x"]);
                }
                assert!(scene.go_on(&again));
                let notes = scene.went_green();
                assert!(notes.contains(&format!("@ {}", &fix[..7])), "{notes}");
                assert_eq!(scene.count_of("workflow run"), 2);
                assert_eq!(scene.passed_checks().result, ChecksResult::Green);
            }
        }

        #[test]
        fn a_fix_that_was_not_pushed_yet_goes_first_on_the_next_continue() {
            if !harness_ready("checks fix waits") {
                return;
            }
            let mut scene = red_scene("fix-waits");
            let red = scene.checks().resume.head;
            scene.fix_commit();
            assert!(scene.go_on(&[]));
            scene.stop_now();
            let part = scene.checks();
            assert_eq!(part.result, ChecksResult::Stopped);
            assert_eq!(part.resume.head, red);
            assert!(part.resume.push_first);
            assert!(scene.go_on(&[started(), viewed(&[("app", "success")])]));
            scene.went_green();
        }

        #[test]
        fn a_red_outlives_another_stop_and_the_fix_after_it_is_pushed() {
            if !harness_ready("checks red kept") {
                return;
            }
            let signed_out = say(&["run", "view"], 4, "");
            let mut scene = red_scene("red-kept");
            assert!(scene.go_on(std::slice::from_ref(&signed_out)));
            assert!(!scene.play().0);
            let part = scene.checks();
            assert_eq!(part.result, ChecksResult::Stopped);
            assert!(part.resume.push_first && part.resume.red);
            // Nothing new: the same red, whatever came between.
            std::fs::write(scene.repo.join("fix.txt"), "not committed\n").unwrap();
            assert!(scene.go_on(&[viewed(&[("app", "failure")])]));
            scene.stops(
                "Phase 2 is built and pushed, and its check is still red on GitHub.",
                "fix",
            );
            let ends = end_patches(&scene.posts);
            let advice = ends.last().unwrap()["loopEnd"]["advice"].as_str().unwrap();
            assert_eq!(advice, loop_checks::STILL_RED_UNCOMMITTED);
            assert!(scene.go_on(&[signed_out]));
            assert!(!scene.play().0);
            scene.fix_commit();
            assert!(scene.go_on(&[started(), viewed(&[("app", "success")])]));
            scene.went_green();
            assert_eq!(scene.count_of("workflow run"), 2);
        }

        #[test]
        fn a_new_commit_after_a_canceled_or_lost_run_gets_its_own_start() {
            if !harness_ready("checks new start") {
                return;
            }
            let lost = [say(&["workflow"], 1, ""), say(&["run", "list"], 0, "[]")];
            let canceled = [started(), viewed(&[("app", "cancelled")])];
            let no_job = json!({ "url": RUN, "status": "completed", "conclusion": "success",
                "jobs": [{ "name": "web", "conclusion": "success" }] });
            let no_job = [started(), say(&["run", "view"], 0, &no_job.to_string())];
            for (name, calls) in [
                ("lost-fixed", lost),
                ("canceled-fixed", canceled),
                ("no-job-fixed", no_job),
            ] {
                let mut scene = scene(name, WORKFLOW, false, &calls);
                assert!(!scene.play().0, "{name}");
                scene.fix_commit();
                assert!(scene.go_on(&[started(), viewed(&[("app", "success")])]));
                scene.went_green();
                assert_eq!(scene.count_of("workflow run"), 2, "{name}");
            }
        }

        #[test]
        fn continue_after_a_red_with_nothing_new_reads_the_same_run_once() {
            if !harness_ready("checks red again") {
                return;
            }
            let mut rerun = red_scene("red-rerun");
            assert!(rerun.go_on(&[viewed(&[("app", "success")])]));
            assert!(rerun.went_green().contains(RUN));
            assert_eq!(rerun.count_of("workflow run"), 1);

            let mut still = red_scene("red-still");
            assert!(still.go_on(&[viewed(&[("app", "failure")])]));
            let seconds = still.stops(
                "Phase 2 is built and pushed, and its check is still red on GitHub.",
                "fix",
            );
            assert_eq!(seconds, 0, "no wait");
            assert_eq!(still.count_of("run view"), 2);
            assert_eq!(still.count_of("workflow run"), 1);
            let ends = end_patches(&still.posts);
            let evidence = ends[1]["docs"][0]["blocks"][0]["md"].as_str().unwrap();
            assert!(evidence.contains("still red on GitHub"), "{evidence}");
        }

        #[test]
        fn continue_after_a_red_pull_request_reads_its_checks_again() {
            if !harness_ready("checks pr red again") {
                return;
            }
            let link = format!("{RUN}/job/8");
            let checks = |bucket: &str| {
                let list = json!([{ "name": "app", "bucket": bucket, "link": link }]);
                say(&["pr", "checks", "34"], 0, &list.to_string())
            };
            let view = || say(&["pr", "view"], 0, PR);
            let mut scene = scene("pr-red", "push and check", true, &[view(), checks("fail")]);
            scene.stops(
                "Phase 2 is built and pushed, but a check failed on GitHub.",
                "fix",
            );
            assert_eq!(scene.checks().source, "pull request checks");
            assert_eq!(scene.checks().run_url, RUN);
            assert!(scene.go_on(&[view(), checks("fail")]));
            scene.stops(
                "Phase 2 is built and pushed, and its check is still red on GitHub.",
                "fix",
            );
            assert!(scene.go_on(&[view(), checks("pass")]));
            scene.went_green();
        }

        #[test]
        fn with_the_box_off_a_resume_never_looks_for_a_wait() {
            if !harness_ready("checks box off resume") {
                return;
            }
            let scene = red_scene("box-off");
            let report = loop_report::load(&scene.home, &scene.repo, "specs/lunch").unwrap();
            for (on, resuming) in [(false, true), (true, false)] {
                let setup = LoopSetup {
                    push_checks: on,
                    commit: true,
                    ..setup()
                };
                let bypass = PermissionMode::Bypass;
                let rec = prepare_with(
                    &scene.repo,
                    "specs/lunch",
                    setup,
                    &report,
                    bypass,
                    true,
                    resuming,
                )
                .unwrap();
                assert!(rec.resume_wait.is_none());
            }
        }

        #[test]
        fn the_summary_names_the_checks_setup_only_with_the_box_on() {
            let mut rec = record("specs/lunch", vec![phase(2)]);
            let md =
                |rec: &RunningRecord| summary_markdown(rec, "2026-12-18", &FinalizeNote::Offer);
            assert!(!md(&rec).contains("Push and wait"));
            rec.setup.push_checks = true;
            let on = md(&rec);
            assert!(
                on.contains("- Commit each phase: ")
                    && on.contains("\n- Push and wait for checks: on (up to 60 minutes)\n- When"),
                "{on}"
            );
            // Start without it turns the box off for the run.
            rec.setup.push_checks = false;
            rec.checks_off_for_run = true;
            let off = md(&rec);
            assert!(
                off.contains("\n- Push and wait for checks: off for this run\n"),
                "{off}"
            );
        }

        #[test]
        fn each_stop_of_the_wait_has_its_words_and_its_button() {
            let url = || RUN.to_string();
            let tool = |problem: HostProblem, pushed: bool| StopCause::HostTool {
                program: "gh".into(),
                problem,
                message: "To get started with GitHub CLI, please run: gh auth login".into(),
                pushed,
            };
            let many = (1..=9).map(|n| format!("app (a-long-name-for-system-{n})"));
            let cases = [
                (
                    StopCause::ChecksRed {
                        failed: many.collect(),
                        url: url(),
                    },
                    "checks-red",
                    "built and pushed, but a check failed on GitHub.",
                    "Rerun them on GitHub if it was a flake",
                    "fix",
                ),
                (
                    StopCause::ChecksCanceled { url: url() },
                    "checks-canceled",
                    "built and pushed, but its check run was canceled on GitHub.",
                    "why the run was canceled",
                    "fix",
                ),
                (
                    StopCause::ChecksTimeout {
                        minutes: 90,
                        url: url(),
                    },
                    "checks-timeout",
                    "built and pushed, but its checks were still running after 90 minutes.",
                    "raise the wait limit in the loop setup",
                    "resume",
                ),
                (
                    tool(HostProblem::SignedOut, false),
                    "host-tool",
                    "built, but gh is signed out.",
                    "Run gh auth login in a terminal",
                    "resume",
                ),
                (
                    tool(HostProblem::Missing, false),
                    "host-tool",
                    "built, but gh is not installed.",
                    "Install gh",
                    "resume",
                ),
                (
                    tool(HostProblem::Unreachable, true),
                    "host-tool",
                    "built and pushed, but gh kept failing.",
                    "Check your connection",
                    "resume",
                ),
                (
                    tool(HostProblem::UnknownHost, false),
                    "host-tool",
                    "built, but the app does not know how to read checks on this remote.",
                    "check it by hand",
                    "resume",
                ),
                (
                    tool(HostProblem::Unreadable, true),
                    "host-tool",
                    "built and pushed, but gh gave an answer the app could not read.",
                    "An update of gh",
                    "resume",
                ),
                (
                    StopCause::RunMissing { page: url() },
                    "run-missing",
                    "built and pushed, but the started run never showed up.",
                    "never starts it a second time",
                    "resume",
                ),
                (
                    StopCause::RunsAmbiguous {
                        urls: vec![url(), url()],
                    },
                    "runs-ambiguous",
                    "built and pushed, but more than one run matches the one it started.",
                    "runs listed below",
                    "resume",
                ),
                (
                    tool(HostProblem::OtherCommit, true),
                    "host-tool",
                    "built and pushed, but its checks belong to another commit.",
                    "Bring their commits in",
                    "resume",
                ),
                (
                    StopCause::NoChecks {
                        pr: Some(34),
                        missing: Vec::new(),
                        url: url(),
                    },
                    "no-checks",
                    "built and pushed, but no checks started for this commit.",
                    "a workflow runs on this pull request",
                    "resume",
                ),
                (
                    StopCause::NoChecks {
                        pr: None,
                        missing: vec!["web".into(), "app".into()],
                        url: url(),
                    },
                    "no-checks",
                    "built and pushed, but no check was found for web and app.",
                    "match the workflow's jobs",
                    "resume",
                ),
                (
                    StopCause::PushRefused("[rejected] (fetch first)".into()),
                    "push-refused",
                    "built, but its push was refused.",
                    "never forces a push",
                    "fix",
                ),
                (
                    StopCause::NoPullRequest { pushed: false },
                    "no-pull-request",
                    "built, but its branch has no open pull request.",
                    "Open a pull request",
                    "fix",
                ),
                (
                    StopCause::NoPullRequest { pushed: true },
                    "no-pull-request",
                    "built and pushed, but its branch has no open pull request.",
                    "Open a pull request",
                    "fix",
                ),
                (
                    StopCause::NoRemoteBranch {
                        branch: "feature/x".into(),
                    },
                    "no-remote-branch",
                    "built, but its branch is not on the remote yet.",
                    "Push the branch",
                    "fix",
                ),
            ];
            for (cause, word, reason, advice, button) in cases {
                assert_eq!(cause_word(&cause), word);
                assert_eq!(
                    stop_reason(&cause, 7, false),
                    format!("Phase 7 is {reason}")
                );
                let said = stop_advice(&cause, None);
                assert!(said.contains(advice), "{said}");
                assert!(said.chars().count() < 300, "{said}");
                assert_eq!(
                    stop_recommend(&cause, &["resume", "fix"]).as_deref(),
                    Some(button),
                    "{word}"
                );
                let line = stop_line(&cause, 7, "", false);
                assert!(line.contains("Phase 7"), "{line}");
                assert_eq!(one_line(&line), line, "never cut short");
                assert!(!should_retry(&cause, &setup(), 0));
            }
        }
    }

    // ------------------------------------------ the Start check and confirm

    mod start_check {
        use super::*;

        const URL: &str = "https://github.com/acme/lunch";
        const PR: &str = r#"{"number":34,"url":"u","state":"OPEN"}"#;

        fn say(words: &[&str], exit: i32, stdout: &str) -> Value {
            json!({ "match": words, "exit": exit, "stdout": stdout })
        }

        /// The stand-in host tool answering `calls`, for a record with the box
        /// on, on `feature/x` of a repository with a bare remote.
        fn scene(name: &str, calls: &[Value]) -> (RunningRecord, PathBuf, HostEntry) {
            let repo = throwaway_repo(&format!("start-{name}"));
            git_in(&repo, &["checkout", "-q", "-b", "feature/x"]);
            bare_remote(&repo);
            git_in(&repo, &["push", "-q", "origin", "feature/x"]);
            let script = repo.parent().unwrap().join("host.json");
            std::fs::write(&script, json!({ "calls": calls }).to_string()).unwrap();
            let mut s = setup();
            s.push_checks = true;
            s.commit = true;
            let mut rec = RunningRecord::new(
                repo.clone(),
                "specs/lunch".into(),
                s,
                vec![phase(2), phase(3)],
            );
            rec.branch = Some("feature/x".into());
            let entry = fake_host_entry(&script);
            (rec, repo, entry)
        }

        fn mark_loop(repo: &Path, n: u32) {
            let file = repo.join(format!("specs/lunch/phase-{n}.md"));
            let text = std::fs::read_to_string(&file)
                .unwrap()
                .replace("Second\n", "Second\n  - Loop: push and check\n");
            std::fs::write(&file, text).unwrap();
        }

        fn texts(lines: &[crate::ui_confirm::ConfirmLine]) -> Vec<&str> {
            lines.iter().map(|l| l.text.as_str()).collect()
        }

        #[test]
        fn a_pass_names_the_pushes_the_earlier_commits_and_the_sign_in() {
            if !harness_ready("start check pass") {
                return;
            }
            let calls = [say(&["auth", "status"], 0, ""), say(&["pr", "view"], 0, PR)];
            let (rec, repo, entry) = scene("pass", &calls);
            mark_loop(&repo, 2);
            let pre = preflight_with(&rec, URL, Some(&entry));
            assert_eq!(
                (pre.ok, pre.repo.as_str(), pre.program.as_str()),
                (true, "acme/lunch", "fake-host")
            );
            let lines = confirm_lines_with(&rec, Some(&pre));
            assert!(texts(&lines).contains(&"Tasks with a Loop: line push feature/x to origin and wait up to 60 minutes for their checks (1 such task, in Phase 2)."), "{lines:?}");
            assert!(texts(&lines).contains(&"fake-host is signed in and can read acme/lunch."));
            assert!(!lines.iter().any(|l| l.text.starts_with("Also pushes")));
            assert_eq!(start_buttons(Some(&pre)), ("Start", None));

            mark_loop(&repo, 3);
            git_in(&repo, &["commit", "-q", "-am", "marks"]);
            let lines = confirm_lines_with(&rec, Some(&pre));
            assert!(
                texts(&lines)
                    .iter()
                    .any(|t| t.ends_with("(2 such tasks, in Phases 2 and 3).")),
                "{lines:?}"
            );
            assert!(texts(&lines).contains(&"Also pushes 1 earlier commit not yet on origin."));
            assert!(confirm_text_with(&rec, Some(&pre))
                .contains("fake-host is signed in and can read acme/lunch."));
        }

        #[test]
        fn with_no_loop_task_left_no_earlier_commit_is_promised() {
            if !harness_ready("start check no loop task") {
                return;
            }
            let (rec, repo, _entry) = scene("no-loop-task", &[]);
            std::fs::write(repo.join("work.txt"), "x\n").unwrap();
            git_in(&repo, &["add", "work.txt"]);
            git_in(&repo, &["commit", "-q", "-m", "work"]);
            let lines = confirm_lines(&rec);
            assert!(texts(&lines)
                .iter()
                .any(|t| t.ends_with("(no such task in the phases left).")));
            assert!(!lines.iter().any(|l| l.text.starts_with("Also pushes")));
        }

        #[test]
        fn pushing_from_the_trunk_is_refused_before_the_confirm() {
            if !harness_ready("start check trunk") {
                return;
            }
            let repo = throwaway_repo("start-trunk");
            git_in(&repo, &["checkout", "-q", "-B", "main"]);
            let mut s = setup();
            s.push_checks = true;
            s.commit = true;
            let report = LoopReport::default();
            let bypass = PermissionMode::Bypass;
            let refused =
                prepare_with(&repo, "specs/lunch", s, &report, bypass, true, true).unwrap_err();
            assert!(
                refused.starts_with("Push and wait for checks never pushes main"),
                "{refused}"
            );
        }

        #[test]
        fn a_signed_out_tool_is_a_callout_with_its_own_words_and_two_other_buttons() {
            if !harness_ready("start check signed out") {
                return;
            }
            let mut out = say(&["auth", "status"], 1, "");
            out["stderr"] = json!("You are not logged into any GitHub hosts.\n");
            let (rec, _repo, entry) = scene("signed-out", &[out]);
            let pre = preflight_with(&rec, URL, Some(&entry));
            let lines = confirm_lines_with(&rec, Some(&pre));
            let callout = lines
                .iter()
                .find(|l| l.kind == "callout")
                .expect("a callout");
            assert_eq!(
                callout.text,
                "fake-host is signed out: run gh auth login in a terminal."
            );
            assert!(texts(&lines).contains(&"You are not logged into any GitHub hosts."));
            assert_eq!(
                start_buttons(Some(&pre)),
                ("Start without it", Some("Check again"))
            );
        }

        #[test]
        fn a_missing_tool_an_unknown_remote_and_a_failed_read_say_which() {
            if !harness_ready("start check failures") {
                return;
            }
            let calls = [say(&["auth", "status"], 0, ""), {
                let mut call = say(&["pr", "view"], 1, "");
                call["stderr"] = json!("error connecting to api.github.com\n");
                call
            }];
            let (rec, _repo, mut entry) = scene("failures", &calls);
            let read = preflight_with(&rec, URL, Some(&entry));
            assert_eq!(read.problem, "fake-host could not read acme/lunch");
            assert_eq!(read.message, "error connecting to api.github.com");

            entry.program = "plan2code-no-such-tool".into();
            let missing = preflight_with(&rec, URL, Some(&entry));
            assert_eq!(missing.problem, "plan2code-no-such-tool is not installed");
            assert_eq!(missing.fix, "install it from https://cli.github.com");

            let unknown = preflight_with(&rec, "https://example.com/a/b", None);
            assert!(!unknown.ok);
            assert_eq!(
                preflight_lines(&unknown)[0].text,
                "The app does not know how to read checks on this remote."
            );
        }

        #[test]
        fn a_branch_with_no_pull_request_passes() {
            if !harness_ready("start check no pr") {
                return;
            }
            let mut none = say(&["pr", "view"], 1, "");
            none["stderr"] = json!("no pull requests found for branch \"feature/x\"\n");
            let (rec, _repo, entry) = scene("no-pr", &[say(&["auth", "status"], 0, ""), none]);
            assert!(preflight_with(&rec, URL, Some(&entry)).ok);
        }

        #[test]
        fn with_the_box_off_nothing_is_checked_and_the_confirm_is_unchanged() {
            let mut rec = record("specs/x", vec![phase(2)]);
            rec.setup.push_checks = false;
            assert_eq!(preflight(&rec), None);
            let lines = confirm_lines_with(&rec, None);
            assert_eq!(lines, confirm_lines(&rec));
            assert!(!lines.iter().any(|l| l.text.contains("Loop:")));
            assert_eq!(start_buttons(None), ("Start", None));
        }

        #[test]
        fn start_without_it_turns_the_box_off_for_this_run_only() {
            let home = std::env::temp_dir().join(format!("plan2code-setup-{}", std::process::id()));
            std::fs::create_dir_all(&home).unwrap();
            let file = home.join("loop-setup.json");
            let project = Path::new("lunch");
            // The keys as the page saves them.
            let mut projects = serde_json::Map::new();
            projects.insert(
                fold_key(project),
                json!({ "commit": true, "pushChecks": true, "checksMinutes": 90 }),
            );
            std::fs::write(
                &file,
                json!({ "schema": 1, "projects": projects }).to_string(),
            )
            .unwrap();
            let setup = read_setup_from(&file, project).unwrap();
            assert_eq!((setup.push_checks, setup.checks_minutes), (true, 90));

            let mut rec =
                RunningRecord::new(project.into(), "specs/x".into(), setup, vec![phase(2)]);
            // A Resume had a stopped wait to pick up.
            rec.resume_wait = Some(ResumeWait {
                phase: 2,
                part: loop_report::ChecksPart::default(),
                task: LoopTask {
                    id: "2.1".into(),
                    workflow: None,
                    jobs: vec![],
                },
                entry: Value::Null,
                local: "abc1234def".into(),
                remote: "abc1234def".into(),
                new_work: false,
            });
            start_without_checks(&mut rec);
            assert!(!rec.setup.push_checks && rec.checks_off_for_run);
            assert!(rec.resume_wait.is_none(), "the stopped wait is dropped");
            assert!(read_setup_from(&file, project).unwrap().push_checks);
        }

        #[test]
        fn a_resume_asks_again_after_a_failed_check_or_on_a_branch_not_agreed_to() {
            let check = |ok| Preflight {
                ok,
                program: "gh".into(),
                repo: "acme/lunch".into(),
                problem: String::new(),
                fix: String::new(),
                message: String::new(),
            };
            let (pass, fail) = (check(true), check(false));
            let mut rec = record("specs/x", vec![phase(2)]);
            rec.setup.push_checks = true;
            rec.branch = Some("feature/x".into());
            let same = Some("feature/x");
            assert!(!push_needs_confirm(&rec, Some(&pass), same));
            assert!(push_needs_confirm(&rec, Some(&fail), same));
            assert!(push_needs_confirm(&rec, Some(&pass), Some("feature/y")));
            assert!(
                push_needs_confirm(&rec, Some(&pass), None),
                "the first push is always asked about"
            );

            rec.setup.push_checks = false;
            assert!(!push_needs_confirm(&rec, None, None), "box off: as before");
        }

        #[test]
        fn a_phase_row_carries_its_latest_checks_and_a_local_commit() {
            let mut rec = record("specs/x", vec![phase(2), phase(3)]);
            let mut part = loop_report::ChecksPart {
                result: ChecksResult::Red,
                run_url: "https://github.com/acme/lunch/actions/runs/7".into(),
                ..Default::default()
            };
            rec.report.entries.push(ReportEntry {
                phase: 2,
                checks: Some(part.clone()),
                ..ReportEntry::default()
            });
            let rows = phase_rows(&rec);
            assert_eq!(
                rows[0]["checks"],
                json!({ "result": "red", "url": part.run_url })
            );
            assert!(rows[0].get("localCommit").is_none());
            assert!(rows[1].get("checks").is_none());

            part.result = ChecksResult::Green;
            part.local_commit = Some("0123456789abcdef".into());
            part.run_url = String::new();
            rec.report.entries.push(ReportEntry {
                phase: 2,
                checks: Some(part),
                ..ReportEntry::default()
            });
            let rows = phase_rows(&rec);
            assert!(rows[0].get("checks").is_none(), "no address, no cell");
            assert_eq!(rows[0]["localCommit"], "0123456");

            // Phase 3 then pushed and went red: that push took the commit.
            rec.report.entries.push(ReportEntry {
                phase: 3,
                checks: Some(loop_report::ChecksPart {
                    result: ChecksResult::Red,
                    pushed: vec!["fedcba9".into()],
                    ..Default::default()
                }),
                ..ReportEntry::default()
            });
            assert!(phase_rows(&rec)[0].get("localCommit").is_none());
        }

        #[test]
        fn a_phase_row_keeps_its_passes_checks_when_a_stop_entry_follows() {
            let mut rec = record("specs/x", vec![phase(2)]);
            let green = loop_report::ChecksPart {
                result: ChecksResult::Green,
                run_url: "https://github.com/acme/lunch/actions/runs/7".into(),
                local_commit: Some("0123456789abcdef".into()),
                ..Default::default()
            };
            rec.report.entries.push(ReportEntry {
                phase: 2,
                result: EntryResult::Passed,
                checks: Some(green.clone()),
                ..ReportEntry::default()
            });
            // The stop before a resume went green: its own wait was red.
            rec.report.entries.push(ReportEntry {
                phase: 2,
                result: EntryResult::Stopped,
                checks: Some(loop_report::ChecksPart {
                    result: ChecksResult::Red,
                    pushed: vec!["fedcba9".into()],
                    ..green.clone()
                }),
                ..ReportEntry::default()
            });
            let rows = phase_rows(&rec);
            assert_eq!(rows[0]["checks"]["result"], "green");
            assert_eq!(rows[0]["localCommit"], "0123456");

            // Stop after this phase adds an entry with no checks at all.
            rec.report.entries.push(ReportEntry {
                phase: 2,
                result: EntryResult::Stopped,
                ..ReportEntry::default()
            });
            assert_eq!(phase_rows(&rec)[0]["checks"]["result"], "green");
        }
    }
}
