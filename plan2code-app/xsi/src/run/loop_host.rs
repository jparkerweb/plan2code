//! The loop host (Phase 8): the Plan2Code app's Implementation Loop, run from
//! its library on a run's copy with no window. Per run: one announce server,
//! so the loop learns which console session is its phase; one agent manager
//! for the copy, whose screen answers the cursor query Windows' terminal sends
//! and the agent's trust question; the agent's environment with the push block
//! and the run's own door entry. The loop's setup is made here, in memory,
//! never read from or written to `loop-setup.json`.
//!
//! The loop builds, reviews and commits each phase itself. XSI follows it from
//! the outside: after each phase it saves the spec copy and `run.json`, checks
//! the phase's commit is on the branch, carries new check failures to the next
//! phase and keeps the leftover Warnings as "Check this" rows.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{DateTime, Local, Utc};
use plan2code_app_lib::agent_manager::{AgentEvent, AgentManager, AgentState};
use plan2code_app_lib::agents::{Agent, PermissionMode};
use plan2code_app_lib::announce::{AnnounceServer, PageNotice};
use plan2code_app_lib::loop_commit;
use plan2code_app_lib::loop_driver::{
    self, AfterLast, EndKind as LoopEndKind, Finding, FixLevel, FixMode, Hooks, HostOptions,
    Launch, Limits, LoopEnded, LoopSetup, LoopSlot, LoopStateEvent, OnQuestion,
    Outcome as PhaseOutcome, Step as LoopStep,
};
use plan2code_app_lib::loop_report::{self, EntryResult, LoopReport};
use plan2code_app_lib::loop_tools;
use plan2code_app_lib::models::StrengthRow;
use plan2code_app_lib::session_reader;
use serde_json::Value;

use super::prompts::strength_of;
use super::record::{BuiltPhase, RunRecord, UsageRecord, WarningRow};
use super::steps::save_spec_copy;
use super::{shown, Step};
use crate::agent_entry::{unattended_for, Limit, Unattended};
use crate::agent_runner::{self, custom_for, limit_seen, model_for, AgentJob, RunContext};
use crate::checks::{CheckResult, NOT_BUILT};
use crate::git;
use crate::guard::{self, CheckJobs};
use crate::project_check::BRANCH;
use crate::project_copy::back_on_branch;
use crate::safe_env;
use crate::screen::{Reply, Screen};
use crate::usage::{self, Usage};

/// Where the failing checks carried from one phase to the next are written,
/// in the copy.
pub const OPEN_FAILURES: &str = "specs/_xsi/open-failures.md";
/// The extra review rounds a phase gets while its review leaves a Critical or
/// a Warning.
pub const REVIEW_ROUNDS: u32 = 2;
/// Minutes without a sign of work before the loop calls a phase silent.
pub const SILENT_MINUTES: u32 = 20;
/// The origin the agent's console is told it is framed by: no window frames
/// it, so the loopback one.
const EMBED_ORIGIN: &str = "http://127.0.0.1";
/// The terminal's size, as for every other step.
const COLS: u16 = 140;
const ROWS: u16 = 45;
/// How long the end of the loop may take to be heard once it stopped running.
const END_WAIT: Duration = Duration::from_secs(10);
/// How long the screen keeps still before a limit message on it counts.
const LIMIT_QUIET: Duration = Duration::from_secs(10);

/* ---------------------------------------------------------------- setup */

/// The loop's setup for a run: review on with two extra rounds, Smart pick,
/// commit on, guess on questions, nothing after the last phase, no retry of
/// its own (XSI's retries are Phase 9's), 20 silent minutes, no notices, and
/// XSI's check of the changed files as the quick check.
pub fn loop_setup(quick_check: &str) -> LoopSetup {
    LoopSetup {
        review: true,
        review_rounds: REVIEW_ROUNDS,
        fix_mode: FixMode::Smart,
        fix: vec![FixLevel::Critical, FixLevel::Warning, FixLevel::Suggestion],
        commit: true,
        on_question: OnQuestion::Guess,
        after_last: AfterLast::OfferFinalize,
        quick_check: quick_check.to_string(),
        retry_once: false,
        silence_minutes: SILENT_MINUTES,
        notify_url: String::new(),
        notify_phases: false,
        phase_strength: false,
        strengths: BTreeMap::new(),
        ..LoopSetup::default()
    }
}

/// The line added to every phase's first prompt: the rules file, and the
/// open failures when there are some. One line of at most 500 characters.
pub fn prompt_line(rules: &Path, open_failures: bool) -> String {
    let first = format!(
        "XSI started this phase, not a person: read the file \"{}\" before anything else and follow it for the whole phase.",
        shown(rules)
    );
    if !open_failures {
        return first;
    }
    let with = format!(
        "{first} Checks that still fail after the phases before are listed in {OPEN_FAILURES}: read it, and never weaken a check to make it pass."
    );
    if with.chars().count() <= loop_driver::PROMPT_LINE_MAX {
        with
    } else {
        first
    }
}

/// The prompt line with what went wrong in the phase's last try, when it
/// fits in the loop's limit; cut to fit otherwise.
pub fn with_retry(line: &str, reason: &str) -> String {
    let reason = reason.split_whitespace().collect::<Vec<_>>().join(" ");
    let with = format!("{line} The last try of this phase did not finish: {reason}");
    if with.chars().count() <= loop_driver::PROMPT_LINE_MAX {
        return with;
    }
    let room = loop_driver::PROMPT_LINE_MAX.saturating_sub(line.chars().count() + 50);
    if room < 20 {
        return line.to_string();
    }
    let cut: String = reason.chars().take(room).collect();
    format!("{line} The last try of this phase did not finish: {cut}...")
}

/// Where the mark of a checkbox list item starts, as `specs.mjs` reads one
/// (`- [x]`, `* [x]`, `1. [x]`), with the mark and what follows its bracket.
fn checkbox(line: &str) -> Option<(usize, char, &str)> {
    let start = line.trim_start();
    let item = match start.strip_prefix(['-', '*']) {
        Some(rest) => rest,
        None => {
            let rest = start.trim_start_matches(|c: char| c.is_ascii_digit());
            if rest.len() == start.len() {
                return None;
            }
            rest.strip_prefix('.')?
        }
    };
    let inner = item.strip_prefix(" [")?;
    let mark = inner.chars().next()?;
    let rest = inner[mark.len_utf8()..].strip_prefix(']')?;
    Some((line.len() - inner.len(), mark, rest))
}

/// The fence a line opens: its character and length. A line that also closes
/// it (```` ```npm test``` ````) opens none.
fn fence(line: &str) -> Option<(char, usize)> {
    let start = line.trim();
    let c = start.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let rest = start.trim_start_matches(c);
    let length = start.len() - rest.len();
    (length >= 3 && !rest.contains(c)).then_some((c, length))
}

/// Whether `line` closes the fence `(c, length)`.
fn closes(line: &str, (c, length): (char, usize)) -> bool {
    let line = line.trim();
    line.len() >= length && line.chars().all(|x| x == c)
}

/// A phase file as Document wrote it: every task open again and the completion
/// summary empty. The agent's notes under a task stay.
pub fn started_over(text: &str) -> String {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let mut out = String::with_capacity(text.len());
    let mut fenced = None;
    let mut in_summary = false;
    for (i, line) in lines.iter().enumerate() {
        if let Some(open) = fenced {
            if closes(line, open) {
                fenced = None;
            }
        } else if let Some(open) = fence(line) {
            // One that is never closed is no sample to skip.
            if lines[i + 1..].iter().any(|l| closes(l, open)) {
                fenced = Some(open);
            }
        } else if line.starts_with("# ") || line.starts_with("## ") {
            in_summary = line
                .trim_start_matches('#')
                .trim()
                .eq_ignore_ascii_case("Phase Completion Summary");
            out.push_str(line);
            if in_summary {
                out.push_str(if line.ends_with("\r\n") { "\r\n" } else { "\n" });
            }
            continue;
        }
        if in_summary {
            continue;
        }
        match checkbox(line) {
            // `specs.mjs` counts a task line inside a sample too. Any other
            // box must hold a real mark: `- [1] RFC 9110` is a source.
            Some((at, mark, rest))
                if rest.trim_start().starts_with("**Task ")
                    || (fenced.is_none()
                        && matches!(mark, 'x' | 'X' | '/' | '!' | '?')
                        && rest.starts_with(char::is_whitespace)) =>
            {
                out.push_str(&line[..at]);
                out.push_str(" ]");
                out.push_str(rest);
            }
            _ => out.push_str(line),
        }
    }
    out
}

/// Write the phase file of `entry`, a phase row of `specs.mjs status`, as
/// [`started_over`] gives it.
fn start_over(copy: &Path, spec: &str, entry: &Value) -> Result<(), String> {
    // The loop says itself what a spec without the file needs.
    let Ok(file) = loop_commit::phase_file(copy, spec, entry) else {
        return Ok(());
    };
    let why = |e: std::io::Error| format!("{}: {e}", file.display());
    let text = std::fs::read_to_string(&file).map_err(why)?;
    let fresh = started_over(&text);
    if fresh != text {
        std::fs::write(&file, fresh).map_err(why)?;
    }
    Ok(())
}

/// The contents of `open-failures.md` for `open`.
pub fn open_failures_text(open: &[String]) -> String {
    if open.is_empty() {
        return "# Failing checks carried from earlier phases\n\nNone: every check that passes on main passes here too.\n".to_string();
    }
    let mut out = String::from(
        "# Failing checks carried from earlier phases\n\nThese checks pass on main and failed after the last phase. Make them pass when this phase's work reaches them; never weaken, skip or delete a check to make it pass.\n\n",
    );
    for name in open {
        out.push_str(&format!("- {name}\n"));
    }
    out
}

/// The failing checks of a phase's report that pass on main.
pub fn open_failures(outcome: &PhaseOutcome, on_main: &CheckResult) -> Vec<String> {
    let mut seen = BTreeSet::new();
    outcome
        .tests
        .as_ref()
        .map(|t| t.failing.clone())
        .unwrap_or_default()
        .into_iter()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty() && !on_main.failures.contains(name))
        .filter(|name| seen.insert(name.clone()))
        .collect()
}

/// Whether a phase's report says the project no longer builds: it names
/// [`NOT_BUILT`] among its failing checks while main builds.
pub fn no_longer_builds(outcome: &PhaseOutcome, on_main: &CheckResult) -> bool {
    on_main.built
        && outcome
            .tests
            .as_ref()
            .is_some_and(|t| t.failing.iter().any(|name| name.trim() == NOT_BUILT))
}

/* ------------------------------------------------------------- the run */

/// The phase agent the loop just started, for a test's pretend agent.
pub struct PhaseAgent {
    pub generation: u64,
    pub screen: Arc<Screen>,
    pub copy: PathBuf,
    manager: Weak<AgentManager>,
    on_page: Arc<dyn Fn(PageNotice) -> bool + Send + Sync>,
}

impl PhaseAgent {
    /// Type into the agent.
    pub fn input(&self, bytes: &[u8]) {
        if let Some(manager) = self.manager.upgrade() {
            let _ = manager.input(bytes);
        }
    }

    /// Announce a console page as the agent's `open` would.
    pub fn announce(&self, workflow: &str, sid: &str) -> bool {
        (self.on_page)(PageNotice {
            url: format!("{EMBED_ORIGIN}/s/{sid}/"),
            sid: sid.to_string(),
            workflow: workflow.to_string(),
        })
    }

    /// Whether this agent is still the manager's running one.
    pub fn is_current(&self) -> bool {
        self.manager.upgrade().is_some_and(|m| {
            let seen = m.snapshot();
            seen.generation == self.generation && seen.state == AgentState::Running
        })
    }
}

/// Called on its own thread each time the loop starts an agent. XSI leaves
/// it empty; tests drive a pretend agent with it.
pub type OnAgent = Arc<dyn Fn(PhaseAgent) + Send + Sync>;

/// What a build may be given besides the run: tests set them.
#[derive(Clone, Default)]
pub struct BuildOptions {
    /// The loop's own timing; `None` is the loop's default.
    pub limits: Option<Limits>,
    /// The agent's `unattended` part and strength rows, when not its own.
    pub part: Option<Unattended>,
    pub rows: Option<BTreeMap<String, StrengthRow>>,
    pub on_agent: Option<OnAgent>,
    /// The extra review rounds, in place of [`REVIEW_ROUNDS`].
    pub review_rounds: Option<u32>,
    /// Set to stop the run: the loop stops at once.
    pub halt: Option<Arc<AtomicBool>>,
}

/// Everything one build needs.
pub struct BuildRun<'a> {
    /// XSI's own folder.
    pub home: &'a Path,
    pub record: &'a mut RunRecord,
    /// The project copy the loop builds in.
    pub copy: &'a Path,
    /// The runs' checks, which name the canvas boards they put back.
    pub checks: Arc<CheckJobs>,
    /// The project's agent.
    pub agent: Agent,
    /// The run's own entry at the door.
    pub ctx: RunContext,
    /// The filled-in rules file.
    pub rules: PathBuf,
    /// XSI's check of the changed files, as the loop runs it (Task 5.11).
    pub quick_check: String,
    /// The checks on plain main (Phase 6).
    pub main_checks: CheckResult,
    pub options: BuildOptions,
    /// Told `build` the moment the step begins and each time a phase is
    /// recorded as built, so the line and the window follow at once.
    pub announce: Option<super::steps::Announce>,
}

/// How a build ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BuildResult {
    /// Every phase was built, reviewed and committed.
    Finished {
        phases: Vec<BuiltPhase>,
        warnings: Vec<WarningRow>,
    },
    /// The loop stopped: `cause` is the loop's word for why (`crash`,
    /// `refused`, `quick-check` and the rest), or XSI's own (`critical`,
    /// `does-not-build`, `not-on-branch`, `git-failed`, `could-not-start`). `again` says
    /// the phase is returned for another try; a leftover Critical and a stop
    /// the person asked for are not.
    Stopped {
        cause: String,
        phase: u32,
        line: String,
        again: bool,
    },
    /// The agent showed its usage limit: the loop was stopped, and the phase
    /// waits for the limit's end.
    AtLimit {
        phase: u32,
        message: String,
        until: Option<DateTime<Local>>,
    },
}

impl BuildResult {
    fn could_not_start(phase: u32, line: String) -> BuildResult {
        BuildResult::Stopped {
            cause: "could-not-start".into(),
            phase,
            line,
            again: false,
        }
    }
}

/// What XSI has seen of the running loop.
#[derive(Default)]
struct Seen {
    /// The session of each phase.
    sids: BTreeMap<u32, String>,
    /// Each phase's report, as first seen in its session.
    outcomes: BTreeMap<u32, PhaseOutcome>,
    /// The loop's report, as last read from its record.
    report: Option<LoopReport>,
    /// The phases committed, with their commits, as the record showed them.
    commits: BTreeMap<u32, String>,
    /// The phase the loop is on.
    current: u32,
    /// A phase after which the project no longer builds.
    broke: Option<u32>,
    /// A phase whose commit is not on the branch.
    off_branch: Option<u32>,
    /// Each agent the loop started (by generation): the phase it worked on
    /// and its usage as last read while it ran.
    used: BTreeMap<u64, (u32, Usage)>,
    /// When the usage was last read.
    used_read: Option<Instant>,
    /// The process group last noted for a crash of XSI.
    noted: Option<u32>,
    /// When each agent was first seen running.
    started: BTreeMap<u64, std::time::SystemTime>,
    /// The usage limit the agent showed, with when it ends.
    at_limit: Option<(String, Option<DateTime<Local>>)>,
    /// The run was asked to stop.
    halted: bool,
    /// When the screen was last read for a limit message.
    limit_read: Option<Instant>,
}

/// What XSI reads of the loop's record on each look.
struct Peek {
    /// The phase the loop is on.
    current: u32,
    step: LoopStep,
    sid: Option<String>,
    /// Each phase and its commit, once made.
    commits: Vec<(u32, Option<String>)>,
    report: LoopReport,
}

/// The loop's record, read without changing it.
fn peek(slot: &LoopSlot) -> Option<Peek> {
    let guard = slot.lock().unwrap_or_else(|p| p.into_inner());
    let rec = guard.as_ref()?;
    Some(Peek {
        current: rec.phases.get(rec.current).map_or(0, |p| p.n),
        step: rec.step,
        sid: rec.sid.clone(),
        commits: rec.phases.iter().map(|p| (p.n, p.commit.clone())).collect(),
        report: rec.report.clone(),
    })
}

fn session_state(sid: &str) -> Option<Value> {
    let home = session_reader::console_home()?;
    session_reader::load(&home, sid).ok().map(|s| s.state)
}

/// A phase's report, as its session's page holds it.
fn outcome_in(state: Option<Value>, phase: u32) -> Option<PhaseOutcome> {
    state
        .and_then(|state| state.get("loopOutcome").cloned())
        .filter(Value::is_object)
        .and_then(|raw| serde_json::from_value::<PhaseOutcome>(raw).ok())
        .filter(|outcome| outcome.phase == phase)
}

/// The report of the phase the loop ended on, when it was never seen while
/// the loop ran. `read` gives a session's page.
fn unread_outcome(
    seen: &Seen,
    ended: Option<&LoopEnded>,
    read: impl Fn(&str) -> Option<Value>,
) -> Option<PhaseOutcome> {
    let ended = ended?;
    if seen.outcomes.contains_key(&ended.phase) {
        return None;
    }
    let sid = seen.sids.get(&ended.phase).or(ended.sid.as_ref())?;
    outcome_in(read(sid), ended.phase)
}

/// Keep XSI's own folder out of git's lists in the copy, so no file made in
/// it during a phase (a challenge, `needs-version.json`) is ever taken into a
/// phase's commit. The file ignores itself too.
fn ignore_own_folder(copy: &Path) -> Result<(), String> {
    let dir = copy.join(super::XSI_SPEC_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(".gitignore"), "*\n").map_err(|e| e.to_string())
}

fn write_open_failures(copy: &Path, open: &[String]) -> Result<(), String> {
    let file = copy.join(OPEN_FAILURES);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let temp = file.with_extension("md.tmp");
    std::fs::write(&temp, open_failures_text(open)).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, &file).map_err(|e| e.to_string())
}

/// The agent's launch for a phase: its own command with XSI's arguments, on
/// the Build strength's model.
fn launch_for(
    agent: &Agent,
    part: &Unattended,
    rows: &BTreeMap<String, StrengthRow>,
    strength: &str,
    ctx: &RunContext,
    run_dir: &Path,
) -> Result<Launch, String> {
    let (model, effort) = model_for(agent, rows, strength, None)?;
    let usage_args = usage::start_args(part.usage.as_ref(), &ctx.tool, run_dir, "build");
    let custom = custom_for(agent, part, false, effort.as_deref(), &usage_args);
    Ok((
        Agent::Custom(custom),
        Some(model),
        None,
        PermissionMode::Bypass,
    ))
}

impl BuildRun<'_> {
    fn spec(&self) -> Option<String> {
        self.record.feature.as_ref().map(|f| format!("specs/{f}"))
    }

    fn run_dir(&self) -> PathBuf {
        self.record.dir(self.home)
    }

    fn head(&self) -> Option<String> {
        // Of XSI's own branch, whatever an agent left the copy on.
        let branch = format!("refs/heads/{BRANCH}");
        git::text(self.copy, &["rev-parse", "--verify", "-q", &branch]).ok()
    }

    /// Build the run's documented phases from `from_phase` on. Saves the run
    /// as it goes; the run's own ending is the caller's.
    pub fn build(&mut self, from_phase: u32) -> BuildResult {
        agent_runner::scrub_inherited_env();
        let Some(spec) = self.spec() else {
            return BuildResult::could_not_start(from_phase, "The run has no spec folder.".into());
        };
        if self.record.build.base.is_none() {
            self.record.build.base = self.head();
            self.record.build.planned = self
                .not_built(&spec)
                .map(|(ready, unready)| [ready, unready].concat())
                .unwrap_or_default();
        }
        if self
            .record
            .begin(self.home, Step::Build, Utc::now())
            .is_err()
        {
            return BuildResult::could_not_start(from_phase, "run.json could not be saved.".into());
        }
        self.tell_build();
        let result = self.build_whole(&spec, from_phase);
        let (words, done) = match &result {
            BuildResult::Finished { .. } => ("done".to_string(), true),
            BuildResult::Stopped { line, .. } => (line.clone(), false),
            BuildResult::AtLimit { message, .. } => (
                format!("the agent reached its usage limit: {message}"),
                false,
            ),
        };
        let _ = self
            .record
            .finish(self.home, Step::Build, &words, done, None, Utc::now());
        result
    }

    /// The build, then any phase an agent added to the plan meanwhile: the
    /// loop lists its phases once, when it starts.
    fn build_whole(&mut self, spec: &str, from_phase: u32) -> BuildResult {
        // On a later try, a phase added without its file would stop the loop
        // again. One of the plan's own that lost its file still goes to an agent.
        let planned = &self.record.build.planned;
        let only = match self.not_built(spec) {
            Ok((ready, unready))
                if !planned.is_empty() && unready.iter().any(|n| !planned.contains(n)) =>
            {
                let own = unready.into_iter().filter(|n| planned.contains(n));
                Some(ready.into_iter().chain(own).collect::<Vec<u32>>())
            }
            _ => None,
        };
        let mut result = self.build_inner(spec, from_phase, only.as_deref());
        loop {
            if !matches!(result, BuildResult::Finished { .. }) {
                return result;
            }
            let (left, unready) = match self.not_built(spec) {
                Ok(found) => found,
                Err(why) => {
                    return BuildResult::Stopped {
                        cause: "plan-unread".into(),
                        phase: from_phase,
                        line: format!("The plan could not be read after the build: {why}"),
                        again: true,
                    }
                }
            };
            let Some(&next) = left.first() else {
                for phase in unready {
                    let row = WarningRow {
                        phase,
                        text: "This phase was added to the plan during the build and was not built: its file or its line in the overview is missing.".into(),
                    };
                    if !self.record.build.warnings.contains(&row) {
                        self.record.build.warnings.push(row);
                    }
                }
                let _ = self.record.save(self.home);
                return BuildResult::Finished {
                    phases: self.record.build.phases.clone(),
                    warnings: self.record.build.warnings.clone(),
                };
            };
            self.record.notes.push(format!(
                "Phase {next} was added to the plan during the build, so it is built too."
            ));
            let before = self.record.build.phases.len();
            result = self.build_inner(spec, next, Some(&left));
            if matches!(result, BuildResult::Finished { .. })
                && self.record.build.phases.len() == before
            {
                return BuildResult::Stopped {
                    cause: "not-built".into(),
                    phase: next,
                    line: format!(
                        "Phase {next} was added to the plan during the build and was not built."
                    ),
                    again: true,
                };
            }
        }
    }

    /// The phases in the plan this run has not built: those the loop can
    /// build, and those whose file or overview line is missing.
    fn not_built(&self, spec: &str) -> Result<(Vec<u32>, Vec<u32>), String> {
        let status = loop_tools::specs_status(self.copy, spec)?;
        let (mut left, mut unready) = (Vec::new(), Vec::new());
        for entry in status["phases"].as_array().into_iter().flatten() {
            let Some(n) = entry["number"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
                continue;
            };
            if self.record.build.phases.iter().any(|p| p.phase == n) {
                continue;
            }
            let ready = entry["checklist"].is_string()
                && loop_commit::phase_file(self.copy, spec, entry).is_ok_and(|f| f.is_file());
            if ready {
                left.push(n);
            } else {
                unready.push(n);
            }
        }
        left.sort_unstable();
        Ok((left, unready))
    }

    /// Build the phases from `from_phase` on, or only those in `only`.
    fn build_inner(&mut self, spec: &str, from_phase: u32, only: Option<&[u32]>) -> BuildResult {
        // Before the first phase: XSI's own folder out of git's lists, and
        // the failures carried so far.
        let carried = self.record.build.open_failures.clone();
        if let Err(why) =
            ignore_own_folder(self.copy).and_then(|()| write_open_failures(self.copy, &carried))
        {
            return BuildResult::could_not_start(
                from_phase,
                format!("{OPEN_FAILURES} could not be written: {why}"),
            );
        }
        match self.all_built(spec, only) {
            Ok(false) => {}
            // Stopped between its last phase and the end of the build.
            Ok(true) => {
                return BuildResult::Finished {
                    phases: self.record.build.phases.clone(),
                    warnings: self.record.build.warnings.clone(),
                }
            }
            Err(why) => {
                return BuildResult::could_not_start(
                    from_phase,
                    format!("The loop could not start: {why}"),
                )
            }
        }
        let mut setup = loop_setup(&self.quick_check);
        if let Some(rounds) = self.options.review_rounds {
            setup.review_rounds = rounds;
        }
        let report = session_reader::console_home()
            .and_then(|home| loop_report::load(&home, self.copy, spec))
            .unwrap_or_default();
        // A documented plan in a project that keeps its specs is uncommitted
        // here; the first phase's commit takes it, as a resumed loop's takes
        // the stopped phase's work. XSI's own folder stays out of every commit.
        let mut rec = match loop_driver::prepare_with(
            self.copy,
            spec,
            setup,
            &report,
            PermissionMode::Bypass,
            true,
            true,
        ) {
            Ok(rec) => rec,
            Err(why) => {
                return BuildResult::could_not_start(
                    from_phase,
                    format!("The loop could not start: {why}"),
                )
            }
        };
        rec.own_dirty
            .retain(|path| !path.starts_with(&format!("{}/", super::XSI_SPEC_DIR)));
        if rec.own_dirty.is_empty() {
            rec.resumed_files = None;
        } else if rec.resumed_files.is_some() {
            rec.resumed_files = Some(rec.own_dirty.len());
        }
        rec.phases
            .retain(|p| p.n >= from_phase && only.is_none_or(|only| only.contains(&p.n)));
        if rec.phases.is_empty() {
            return BuildResult::could_not_start(
                from_phase,
                format!("No phase from Phase {from_phase} on is left to build."),
            );
        }
        let first_phase = rec.phases[0].n;
        let retry = self
            .record
            .retry
            .clone()
            .filter(|note| note.step == Step::Build);
        let line = prompt_line(&self.rules, !carried.is_empty());
        rec.host = HostOptions {
            prompt_line: Some(match &retry {
                Some(note) => with_retry(&line, &note.reason),
                None => line,
            }),
            warnings_go_on: true,
            library_host: true,
        };

        let part = self
            .options
            .part
            .clone()
            .unwrap_or_else(|| unattended_for(&self.agent));
        let rows = self
            .options
            .rows
            .clone()
            .unwrap_or_else(|| loop_driver::strength_rows_for(&self.agent));
        let strength = retry
            .map(|note| note.strength)
            .unwrap_or_else(|| strength_of(&self.record.settings.strengths, Step::Build));
        let launch = match launch_for(
            &self.agent,
            &part,
            &rows,
            strength.word(),
            &self.ctx,
            &self.run_dir(),
        ) {
            Ok(launch) => launch,
            Err(why) => return BuildResult::could_not_start(first_phase, why),
        };
        let env = match safe_env::safe_env(self.copy) {
            Ok(env) => env,
            Err(why) => return BuildResult::could_not_start(first_phase, why),
        };

        let slot: LoopSlot = Arc::new(Mutex::new(None));
        let host = match Host::start(
            self.copy,
            &self.run_dir(),
            &part,
            &slot,
            self.options.on_agent.clone(),
        ) {
            Ok(host) => host,
            Err(why) => return BuildResult::could_not_start(first_phase, why),
        };
        let mut agent_env = host
            .server
            .agent_env(EMBED_ORIGIN, env!("CARGO_PKG_VERSION"));
        agent_env.extend(env);
        agent_env.push(("XSI_DOOR".to_string(), self.ctx.door.url()));
        agent_env.push(("XSI_KEY".to_string(), self.ctx.keys.agent.clone()));
        agent_env.push((
            "XSI_TOOL".to_string(),
            self.ctx.tool.to_string_lossy().into_owned(),
        ));
        host.manager.set_env(agent_env);
        let _ = host.manager.resize(COLS, ROWS);

        let (tx, rx) = channel::<LoopStateEvent>();
        let tx = Mutex::new(tx);
        let hooks = Hooks {
            emit: Box::new(move |event| {
                let _ = tx.lock().unwrap_or_else(|p| p.into_inner()).send(event);
            }),
            attention: Box::new(|| {}),
        };
        let begun = loop_driver::begin_with_limits(
            &slot,
            Arc::clone(&host.manager),
            rec,
            launch,
            hooks,
            self.options.limits.unwrap_or_default(),
        );
        if let Err(why) = begun {
            host.manager.stop();
            return BuildResult::could_not_start(
                first_phase,
                format!("The loop could not start: {why}"),
            );
        }

        let mut seen = Seen {
            current: first_phase,
            ..Seen::default()
        };
        let mut ended: Option<LoopEnded> = None;
        let mut stopped_at: Option<Instant> = None;
        loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(event) => {
                    if let Some(detail) = event.ended {
                        ended = Some(detail);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                // The loop's hooks are gone: look again a little later.
                Err(RecvTimeoutError::Disconnected) => thread::sleep(Duration::from_millis(50)),
            }
            self.follow(&slot, &host.manager, &mut seen);
            self.watch(&slot, &host, &part, &mut seen);
            if ended.is_some() && !loop_driver::is_running(&slot) {
                break;
            }
            if !loop_driver::is_running(&slot) {
                let since = *stopped_at.get_or_insert_with(Instant::now);
                if since.elapsed() >= END_WAIT {
                    break;
                }
            }
        }
        // An agent that keeps drawing at its limit is never quiet, and one that
        // left at once can be gone before a look: read the last screen.
        let gave_up = matches!(
            ended.as_ref().and_then(|e| e.cause),
            Some("crash" | "silence" | "no-session")
        );
        if gave_up && !seen.halted && seen.at_limit.is_none() {
            seen.at_limit = part.limit.as_ref().and_then(|l| host.limit_shown(l));
        }
        host.manager.stop();
        // The loop drops its record as it ends, so a report posted just before
        // the end can go unseen by `follow`: read it once more here, or a stop
        // on a Critical finding would count as an ordinary refusal and be
        // tried again.
        if let Some(outcome) = unread_outcome(&seen, ended.as_ref(), session_state) {
            self.carry_failures(&slot, &outcome);
            if no_longer_builds(&outcome, &self.main_checks) && seen.broke.is_none() {
                seen.broke = Some(outcome.phase);
            }
            seen.outcomes.insert(outcome.phase, outcome);
        }
        self.finish_build(&seen, ended)
    }

    /// Stop the loop when the run is asked to stop or the agent shows its
    /// usage limit: an open session never carries on by itself after the
    /// limit, since the place may belong to another run by then.
    fn watch(&mut self, slot: &LoopSlot, host: &Host, part: &Unattended, seen: &mut Seen) {
        if seen.halted || seen.at_limit.is_some() || !loop_driver::is_running(slot) {
            return;
        }
        if self
            .options
            .halt
            .as_ref()
            .is_some_and(|halt| halt.load(Ordering::SeqCst))
        {
            seen.halted = true;
            let _ = loop_driver::request_stop_now(slot, Some(&host.manager), |_| {});
            return;
        }
        let Some(limit) = part.limit.as_ref() else {
            return;
        };
        // The agent is done and quiet while the loop checks and commits.
        if peek(slot).is_some_and(|p| matches!(p.step, LoopStep::Checking | LoopStep::Commit)) {
            return;
        }
        // The words may stand in a file the agent shows: an agent at its limit
        // ends or goes quiet, one at work keeps drawing. One that ended is
        // read at once, since the loop soon starts another on a clean screen.
        let ended = matches!(host.manager.snapshot().state, AgentState::Ended { .. });
        let quiet = host.screen.quiet_for();
        let read_lately = seen
            .limit_read
            .is_some_and(|at| at.elapsed() < Duration::from_secs(2));
        if !ended && (quiet < LIMIT_QUIET || read_lately) {
            return;
        }
        seen.limit_read = Some(Instant::now());
        if let Some(found) = host.limit_shown(limit) {
            seen.at_limit = Some(found);
            let _ = loop_driver::request_stop_now(slot, Some(&host.manager), |_| {});
        }
    }

    /// Look at the running loop once: its phase's session, its commits.
    fn follow(&mut self, slot: &LoopSlot, manager: &Arc<AgentManager>, seen: &mut Seen) {
        let Some(Peek {
            current,
            sid,
            commits: phases,
            report,
            ..
        }) = peek(slot)
        else {
            return;
        };
        seen.current = current;
        seen.report = Some(report);
        self.read_usage(manager, seen, false);
        if let Some(sid) = sid {
            seen.sids.entry(current).or_insert(sid);
        }
        // A report seen for the first time: carry its failures forward.
        if let Some(sid) = seen.sids.get(&current).cloned() {
            if !seen.outcomes.contains_key(&current) {
                if let Some(outcome) = outcome_in(session_state(&sid), current) {
                    self.carry_failures(slot, &outcome);
                    if no_longer_builds(&outcome, &self.main_checks) && seen.broke.is_none() {
                        seen.broke = Some(current);
                        let _ = loop_driver::request_stop_now(slot, Some(manager), |_| {});
                    }
                    seen.outcomes.insert(current, outcome);
                }
            }
        }
        for (n, commit) in phases {
            let Some(commit) = commit else { continue };
            // A phase that goes back for another try is not built: its commit
            // comes off the branch before that try.
            if seen.broke == Some(n) {
                continue;
            }
            if let std::collections::btree_map::Entry::Vacant(slot_for) = seen.commits.entry(n) {
                slot_for.insert(commit.clone());
                self.read_usage(manager, seen, true);
                let used = phase_usage(seen, n);
                if !self.phase_done(n, &commit, &used) && seen.off_branch.is_none() {
                    seen.off_branch = Some(n);
                    let _ = loop_driver::request_stop_now(slot, Some(manager), |_| {});
                }
            }
        }
    }

    /// Read the running agent's usage, at most once a second unless `now`,
    /// and keep it under its generation and the phase it works on. Every
    /// agent the loop starts reports to the same file, so each is read while
    /// it runs.
    fn read_usage(&mut self, manager: &Arc<AgentManager>, seen: &mut Seen, now: bool) {
        let running = manager.snapshot();
        if running.state != AgentState::Running || running.generation == 0 {
            return;
        }
        let new_agent = !seen.used.contains_key(&running.generation);
        if new_agent {
            let run_dir = self.run_dir();
            agent_runner::forget_process(&run_dir, seen.noted.take());
            seen.noted = manager.process_id();
            agent_runner::note_process(&run_dir, seen.noted);
        }
        let due = seen
            .used_read
            .is_none_or(|at| at.elapsed() >= Duration::from_secs(1));
        if !(now || new_agent || due) {
            return;
        }
        seen.used_read = Some(Instant::now());
        let job = AgentJob {
            agent: self.agent.clone(),
            strength: String::new(),
            effort: None,
            prompt: String::new(),
            folder: self.copy.to_path_buf(),
            read_only: false,
            extra_env: Vec::new(),
            run_dir: self.run_dir(),
            step: "build".to_string(),
        };
        let began = *seen
            .started
            .entry(running.generation)
            .or_insert_with(std::time::SystemTime::now);
        // The status file still holds the last agent's figure until this one
        // writes it: it counts only once it changed after this agent began.
        let stale = std::fs::metadata(usage::status_file(&self.run_dir(), "build"))
            .and_then(|m| m.modified())
            .is_ok_and(|changed| changed < began);
        let used = if new_agent || stale {
            Usage {
                not_known: Some("Not known yet: the agent has not reported its usage.".into()),
                ..Usage::default()
            }
        } else {
            usage::read_usage(&self.agent, &job)
        };
        let phase = seen
            .used
            .get(&running.generation)
            .map_or(seen.current, |(phase, _)| *phase);
        seen.used.insert(running.generation, (phase, used));
    }

    /// Write the open failures of a phase's report and name the file in the
    /// next phase's prompt line.
    fn carry_failures(&mut self, slot: &LoopSlot, outcome: &PhaseOutcome) {
        let open = open_failures(outcome, &self.main_checks);
        if write_open_failures(self.copy, &open).is_err() {
            self.record.notes.push(format!(
                "{OPEN_FAILURES} could not be written after Phase {}.",
                outcome.phase
            ));
        }
        if let Some(rec) = slot.lock().unwrap_or_else(|p| p.into_inner()).as_mut() {
            rec.host.prompt_line = Some(prompt_line(&self.rules, !open.is_empty()));
        }
        self.record.build.open_failures = open;
        let _ = self.record.save(self.home);
    }

    /// A phase the loop committed: record it, read the agent's figure, save
    /// the spec copy and `run.json`. False when the commit is not on the branch.
    fn phase_done(&mut self, n: u32, commit: &str, used: &Usage) -> bool {
        // The loop keeps a short id; the run keeps the full one.
        let full = git::text(
            self.copy,
            &[
                "rev-parse",
                "--verify",
                "-q",
                &format!("{commit}^{{commit}}"),
            ],
        )
        .ok()
        .filter(|id| !id.is_empty());
        let Some(full) = full else {
            self.record
                .notes
                .push(format!("Phase {n}'s commit {commit} is not in the copy."));
            let _ = self.record.save(self.home);
            return false;
        };
        let commit = full.as_str();
        self.record
            .usage
            .insert(format!("build-phase-{n}"), UsageRecord::from(used));
        usage::remember(self.home, &self.record.settings.agent, used, Utc::now());
        if !self.is_on_branch(commit) {
            // Not built as far as the run goes: the phase goes again, and the
            // spec in the copy may be another branch's.
            let _ = self.record.save(self.home);
            return false;
        }
        if !self.record.build.phases.iter().any(|p| p.phase == n) {
            self.record.build.phases.push(BuiltPhase {
                phase: n,
                commit: Some(commit.to_string()),
            });
            let build = &self.record.build;
            let total = build.planned.len().max(build.phases.len());
            let value = self.record.bar_value(Step::Build.word(), total);
            self.record.raise_bar(value);
        }
        if !self.record.commits.iter().any(|c| c == commit) {
            self.record.commits.push(commit.to_string());
        }
        self.record.branch_at = Some(commit.to_string());
        // The phase a retry was for is built.
        if self
            .record
            .retry
            .as_ref()
            .is_some_and(|n| n.step == Step::Build)
        {
            self.record.retry = None;
        }
        if let Err(why) = save_spec_copy(&self.run_dir(), self.copy, self.record.feature.as_deref())
        {
            self.record.notes.push(format!(
                "The spec copy after Phase {n} could not be saved: {why}"
            ));
        }
        let _ = self.record.save(self.home);
        self.tell_build();
        true
    }

    /// Tell the caller the build moved: it began, or a phase was built.
    fn tell_build(&self) {
        if let Some(announce) = &self.announce {
            announce(Step::Build.word());
        }
    }

    /// Whether `commit` is on the run's branch. A git that fails (a computer
    /// under load) is asked again; one that keeps failing is a no, with a note.
    fn is_on_branch(&mut self, commit: &str) -> bool {
        let branch = format!("refs/heads/{BRANCH}");
        let asked = git::patiently(|| git::is_ancestor(self.copy, commit, &branch));
        asked.unwrap_or_else(|why| {
            self.record.notes.push(format!(
                "Git could not say whether commit {commit} is on the {BRANCH} branch: {why}"
            ));
            false
        })
    }

    /// Each phase the loop's own report calls committed, with its full commit
    /// id where the copy holds it.
    fn reported_commits(&self) -> Vec<(u32, String)> {
        let report = self
            .spec()
            .and_then(|spec| loop_report::load(&session_reader::console_home()?, self.copy, &spec));
        let Some(report) = report else {
            return Vec::new();
        };
        report
            .passed()
            .into_iter()
            .filter_map(|entry| {
                let name = format!("{}^{{commit}}", entry.commit.as_deref()?);
                let full = git::text(self.copy, &["rev-parse", "--verify", "-q", &name]).ok()?;
                (!full.is_empty()).then_some((entry.phase, full))
            })
            .collect()
    }

    /// Before the loop looks at the spec: a phase it shows done that the run
    /// never noted is opened again, so no phase is ever skipped unbuilt. True
    /// when every phase is done and noted, each with its commit on the
    /// branch, so nothing is left to build.
    fn all_built(&mut self, spec: &str, only: Option<&[u32]>) -> Result<bool, String> {
        let status = loop_tools::specs_status(self.copy, spec)?;
        let noted: Vec<u32> = self.record.build.phases.iter().map(|p| p.phase).collect();
        let phases: Vec<(u32, &Value)> = status["phases"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| Some((u32::try_from(p["number"].as_u64()?).ok()?, p)))
            .filter(|(n, _)| noted.contains(n) || only.is_none_or(|only| only.contains(n)))
            .collect();
        let unnoted: Vec<u32> = phases
            .iter()
            .filter(|(n, p)| loop_driver::checklist_done(p) && !noted.contains(n))
            .map(|(n, _)| *n)
            .collect();
        if !unnoted.is_empty() {
            loop_commit::reopen(self.copy, spec, &unnoted)?;
            for n in unnoted {
                self.record.notes.push(format!(
                    "Phase {n} was marked done with no commit of this run, so it is built again."
                ));
            }
        }
        // An agent builds nothing in a phase its overview row calls blocked.
        let blocked: Vec<u32> = phases
            .iter()
            .filter(|(n, p)| p["checklist"] == "blocked" && !noted.contains(n))
            .map(|(n, _)| *n)
            .collect();
        loop_commit::reopen(self.copy, spec, &blocked)?;
        // The scheduler put aside the code of a phase that did not end, but
        // the ticks its agent set came back with the spec: the next agent
        // starts at the first open task and would leave that code out.
        for (n, entry) in &phases {
            if !noted.contains(n) {
                start_over(self.copy, spec, entry)?;
            }
        }
        if phases.is_empty() || phases.iter().any(|(n, _)| !noted.contains(n)) {
            return Ok(false);
        }
        let branch = format!("refs/heads/{BRANCH}");
        for built in &self.record.build.phases {
            let commit = built.commit.as_deref().unwrap_or_default();
            if !git::patiently(|| git::is_ancestor(self.copy, commit, &branch))
                .map_err(|e| e.to_string())?
            {
                return Err(format!(
                    "Phase {}'s commit is not on the branch.",
                    built.phase
                ));
            }
        }
        Ok(true)
    }

    /// What the loop's end leaves for the run.
    fn finish_build(&mut self, seen: &Seen, ended: Option<LoopEnded>) -> BuildResult {
        // An agent may have left the copy on another branch, whose files and
        // commits are not the run's.
        let elsewhere = back_on_branch(self.copy).err();
        // Boards the loop's checks put back, and any changed since the last.
        let mut boards = self.checks.take_boards(&self.ctx.run);
        if elsewhere.is_none() {
            match guard::put_back_boards(self.copy, &self.record.settings) {
                Ok(names) => boards.extend(names),
                Err(why) => self
                    .record
                    .notes
                    .push(format!("The canvas boards could not be put back: {why}")),
            }
        }
        boards.sort();
        boards.dedup();
        self.record.note_boards(&boards);
        let mut off_branch = seen.off_branch;
        let mut unread = None;
        // The commits the loop made, from the branch itself.
        if let Some(base) = self.record.build.base.clone() {
            let range = format!("{base}..refs/heads/{BRANCH}");
            let made: Vec<String> =
                match git::patiently(|| git::text(self.copy, &["rev-list", "--reverse", &range])) {
                    Ok(text) => text.lines().map(str::to_string).collect(),
                    Err(why) => {
                        unread = Some(why.to_string());
                        Vec::new()
                    }
                };
            if let Some(first) = made.first() {
                self.record.build.first_commit = Some(first.clone());
            }
            if let Some(last) = made.last() {
                self.record.build.last_commit = Some(last.clone());
            }
            // The loop drops its record as it ends, so a phase committed just
            // before (a stop during its commit) can go unseen by `follow`. Its
            // report on disk names every phase it committed: one not noted
            // here would leave the run without that phase.
            for (n, commit) in self.reported_commits() {
                let noted = self.record.build.phases.iter().any(|p| p.phase == n);
                if noted || seen.broke == Some(n) || !made.contains(&commit) {
                    continue;
                }
                let used = phase_usage(seen, n);
                if !self.phase_done(n, &commit, &used) {
                    off_branch.get_or_insert(n);
                }
            }
            // The last phase's commit, when the loop finished faster than it
            // was seen in the record.
            if matches!(&ended, Some(e) if e.kind == LoopEndKind::Finished) {
                if let Some(last) = made.last() {
                    let known = self
                        .record
                        .build
                        .phases
                        .iter()
                        .any(|p| p.commit.as_deref() == Some(last.as_str()));
                    let n = ended.as_ref().map_or(seen.current, |e| e.phase);
                    if !known && seen.broke != Some(n) {
                        let used = phase_usage(seen, n);
                        // Finished with that phase not noted, a run that
                        // carries on would take its commit off again.
                        if !self.phase_done(n, last, &used) {
                            off_branch.get_or_insert(n);
                        }
                    }
                }
            }
        }

        // The phase the loop ended on, unfinished: what its agents used still
        // counts.
        let open = seen.current;
        if !self.record.build.phases.iter().any(|p| p.phase == open)
            && off_branch != Some(open)
            && seen.used.values().any(|(p, _)| *p == open)
        {
            let used = phase_usage(seen, open);
            self.record
                .usage
                .insert(format!("build-phase-{open}"), UsageRecord::from(&used));
            usage::remember(self.home, &self.record.settings.agent, &used, Utc::now());
        }
        let warnings = leftover_warnings(seen, ended.as_ref());
        for row in &warnings {
            if !self.record.build.warnings.contains(row) {
                self.record.build.warnings.push(row.clone());
            }
        }
        let criticals = leftover_criticals(seen, ended.as_ref());
        if elsewhere.is_none() && off_branch.is_none() {
            let _ = save_spec_copy(&self.run_dir(), self.copy, self.record.feature.as_deref());
        }
        let _ = self.record.save(self.home);
        agent_runner::forget_process(&self.run_dir(), seen.noted);

        if let Some((message, until)) = &seen.at_limit {
            return BuildResult::AtLimit {
                phase: seen.current,
                message: message.clone(),
                until: *until,
            };
        }
        if seen.halted {
            return BuildResult::Stopped {
                cause: "halted".into(),
                phase: seen.current,
                line: "The run was stopped.".into(),
                again: false,
            };
        }

        if let Some(n) = seen.broke {
            return BuildResult::Stopped {
                cause: "does-not-build".into(),
                phase: n,
                line: format!(
                    "The project no longer builds after Phase {n}, so that phase goes back for another try."
                ),
                again: true,
            };
        }
        if let Some(why) = unread {
            return BuildResult::Stopped {
                cause: "git-failed".into(),
                phase: seen.current,
                line: format!("Git could not list the commits of the build: {why}"),
                again: true,
            };
        }
        if let Some(n) = off_branch {
            return BuildResult::Stopped {
                cause: "not-on-branch".into(),
                phase: n,
                line: format!("Phase {n}'s commit is not on the branch."),
                again: true,
            };
        }
        if let Some(why) = elsewhere {
            return BuildResult::Stopped {
                cause: "not-on-branch".into(),
                phase: seen.current,
                line: format!("While Phase {} was built {why}", seen.current),
                again: true,
            };
        }
        if let Some((n, text)) = criticals.first() {
            return BuildResult::Stopped {
                cause: "critical".into(),
                phase: *n,
                line: format!("Phase {n} left a Critical finding: {text}"),
                again: false,
            };
        }
        match ended {
            Some(e) if e.kind == LoopEndKind::Finished => BuildResult::Finished {
                phases: self.record.build.phases.clone(),
                warnings: self.record.build.warnings.clone(),
            },
            Some(e) => {
                let cause = e.cause.unwrap_or("stopped").to_string();
                let again = cause != "person";
                BuildResult::Stopped {
                    cause,
                    phase: e.phase,
                    line: e.line,
                    again,
                }
            }
            None => BuildResult::Stopped {
                cause: "no-end".into(),
                phase: seen.current,
                line: "The loop ended without saying how.".into(),
                again: true,
            },
        }
    }
}

/// A phase's usage over every agent the loop started for it (the phase's own
/// and its review rounds): the sum of their figures, only when each gave one
/// in one unit; the windows as last read.
fn phase_usage(seen: &Seen, phase: u32) -> Usage {
    let all: Vec<&Usage> = seen
        .used
        .values()
        .filter(|(p, _)| *p == phase)
        .map(|(_, u)| u)
        .collect();
    let mut total: Option<usage::Figure> = None;
    let mut whole = !all.is_empty();
    for used in &all {
        match (&used.figure, total.as_mut()) {
            (None, _) => whole = false,
            (Some(f), None) => total = Some(f.clone()),
            (Some(f), Some(sum)) if sum.unit == f.unit => {
                sum.amount += f.amount;
                sum.is_list_price |= f.is_list_price;
            }
            (Some(_), Some(_)) => whole = false,
        }
    }
    let figure = total.filter(|_| whole);
    Usage {
        windows: all.last().map(|u| u.windows.clone()).unwrap_or_default(),
        not_known: figure.is_none().then(|| {
            all.iter()
                .find_map(|u| u.not_known.clone())
                .unwrap_or_else(|| "Not known: not every agent of this phase gave a figure.".into())
        }),
        figure,
    }
}

/// A leftover Warning in the words the loop's end detail uses for it.
fn warning_text(finding: &Finding) -> String {
    let title = finding
        .title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let file = finding.file.trim();
    match (title.is_empty(), file.is_empty()) {
        (false, false) => format!("Warning left: {title} ({file})"),
        (false, true) => format!("Warning left: {title}"),
        (true, false) => format!("Warning left in {file}"),
        (true, true) => "Warning left: not named in the report".to_string(),
    }
}

/// The leftover Warnings each phase that went on carried, from the end
/// detail and the report's entries, each text once per phase.
fn leftover_warnings(seen: &Seen, ended: Option<&LoopEnded>) -> Vec<WarningRow> {
    let mut rows: Vec<WarningRow> = Vec::new();
    let mut add = |phase: u32, text: &str| {
        let text = text.trim();
        if text.is_empty() {
            return;
        }
        let row = WarningRow {
            phase,
            text: text.to_string(),
        };
        if !rows.contains(&row) {
            rows.push(row);
        }
    };
    if let Some(ended) = ended {
        for phase in &ended.warnings {
            for text in &phase.warnings {
                add(phase.phase, text);
            }
        }
    }
    if let Some(report) = &seen.report {
        for entry in &report.entries {
            if entry.result != EntryResult::Passed || !seen.commits.contains_key(&entry.phase) {
                continue;
            }
            for finding in &entry.left_open {
                if finding.level == FixLevel::Warning {
                    add(entry.phase, &warning_text(finding));
                }
            }
        }
    }
    rows.sort_by_key(|row| row.phase);
    rows
}

/// The Criticals a phase left: in a committed phase's report entry, or in the
/// report of the phase the loop stopped on.
fn leftover_criticals(seen: &Seen, ended: Option<&LoopEnded>) -> Vec<(u32, String)> {
    let mut found = Vec::new();
    if let Some(report) = &seen.report {
        for entry in &report.entries {
            if entry.result != EntryResult::Passed {
                continue;
            }
            for finding in &entry.left_open {
                if finding.level == FixLevel::Critical {
                    found.push((entry.phase, finding.title.clone()));
                }
            }
        }
    }
    if let Some(ended) = ended.filter(|e| e.kind == LoopEndKind::Stopped) {
        if let Some(outcome) = seen.outcomes.get(&ended.phase) {
            if let Some(review) = &outcome.review {
                let listed: Vec<&str> = review
                    .unfixed
                    .iter()
                    .filter(|f| f.level == FixLevel::Critical)
                    .map(|f| f.title.as_str())
                    .collect();
                if let Some(title) = listed.first() {
                    found.push((ended.phase, (*title).to_string()));
                } else if review.left.critical > 0 {
                    found.push((ended.phase, "a Critical finding was left unfixed".into()));
                }
            }
        }
    }
    found
}

/* ------------------------------------------------------------- the host */

/// The announce server, the agent manager and its screen, for one build.
struct Host {
    server: Arc<AnnounceServer>,
    manager: Arc<AgentManager>,
    screen: Arc<Screen>,
}

impl Host {
    /// The usage limit on the screen now, with its end.
    fn limit_shown(&self, limit: &Limit) -> Option<(String, Option<DateTime<Local>>)> {
        limit_seen(
            limit,
            &self.screen.plain_tail(),
            &self.screen.spaced_tail(),
            self.screen.shown_at(),
        )
    }

    fn start(
        copy: &Path,
        run_dir: &Path,
        part: &Unattended,
        slot: &LoopSlot,
        on_agent: Option<OnAgent>,
    ) -> Result<Host, String> {
        #[cfg(unix)]
        let announced =
            Arc::new(plan2code_app_lib::console_supervisor::AnnouncedConsoles::default());
        let on_page: Arc<dyn Fn(PageNotice) -> bool + Send + Sync> = {
            let slot = Arc::clone(slot);
            #[cfg(unix)]
            let announced = Arc::clone(&announced);
            Arc::new(move |notice: PageNotice| {
                let state = session_state(&notice.sid).unwrap_or(Value::Null);
                #[cfg(unix)]
                announced.record(&notice.sid);
                loop_driver::note_page(&slot, &notice.workflow, &notice.sid, &state);
                true
            })
        };
        let server = {
            let on_page = Arc::clone(&on_page);
            Arc::new(AnnounceServer::start(Arc::new(move |notice| {
                on_page(notice)
            }))?)
        };

        let manager_slot: Arc<Mutex<Option<Weak<AgentManager>>>> = Arc::new(Mutex::new(None));
        let reply: Reply = {
            let slot = Arc::clone(&manager_slot);
            Arc::new(move |bytes: &[u8]| {
                let manager = slot
                    .lock()
                    .ok()
                    .and_then(|s| s.as_ref().and_then(Weak::upgrade));
                if let Some(manager) = manager {
                    let _ = manager.input(bytes);
                }
            })
        };
        let raw = run_dir.join("screens").join("build.raw");
        let screen = Screen::new(Some(raw), part.trust.as_ref(), reply);
        let last_generation = Arc::new(Mutex::new(0u64));
        let sink = {
            let screen = Arc::clone(&screen);
            let manager_slot = Arc::clone(&manager_slot);
            let on_page = Arc::clone(&on_page);
            let copy = copy.to_path_buf();
            Arc::new(move |event: AgentEvent| match event {
                AgentEvent::Output(bytes) => screen.feed(&bytes),
                AgentEvent::State(seen) => {
                    if seen.state != AgentState::Running {
                        return;
                    }
                    let mut last = last_generation.lock().unwrap_or_else(|p| p.into_inner());
                    if seen.generation <= *last {
                        return;
                    }
                    *last = seen.generation;
                    screen.new_start();
                    if let Some(hook) = &on_agent {
                        let weak = manager_slot
                            .lock()
                            .ok()
                            .and_then(|s| s.clone())
                            .unwrap_or_default();
                        let agent = PhaseAgent {
                            generation: seen.generation,
                            screen: Arc::clone(&screen),
                            copy: copy.clone(),
                            manager: weak,
                            on_page: Arc::clone(&on_page),
                        };
                        let hook = Arc::clone(hook);
                        // The sink runs with the manager locked: the hook
                        // types into the agent, so it runs apart.
                        thread::spawn(move || hook(agent));
                    }
                }
            })
        };
        let manager = Arc::new(AgentManager::new(copy.to_path_buf(), sink));
        if let Ok(mut held) = manager_slot.lock() {
            *held = Some(Arc::downgrade(&manager));
        }
        {
            let server = Arc::clone(&server);
            manager.set_forget_session(Arc::new(move || server.forget_current()));
        }
        #[cfg(unix)]
        {
            use plan2code_app_lib::console_supervisor::{
                find_console_dir, stop_announced_on_end, stop_console_session,
            };
            let project = copy.to_path_buf();
            manager.set_ended(stop_announced_on_end(
                Arc::clone(&announced),
                || None,
                move |sid| {
                    let _ = find_console_dir()
                        .and_then(|dir| stop_console_session(&dir, &project, sid));
                },
            ));
        }
        Ok(Host {
            server,
            manager,
            screen,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use plan2code_app_lib::loop_driver::{ReviewPart, TestsPart};

    #[test]
    fn a_phase_that_starts_over_has_its_tasks_open_and_no_summary() {
        let text = "# Phase 2: P\r\n\r\n**Status:** In Progress\r\n\r\n## Tasks\r\n\r\n- [x] **Task 2.1:** One [x]\r\n  - [X] a part\r\n  - Test: it\r\n- [?] **Task 2.2:** Two\r\n- [!] **Task 2.3:** Three\r\n  > BLOCKED: no key.\r\n- [ ] **Task 2.4:** Four\r\n\r\n```\r\n- [x] sample\r\n## Phase Completion Summary\r\n```\r\n\r\n## Phase Completion Summary\r\n\r\nBuilt it.\r\n\r\n### More\r\n\r\nWords.\r\n\r\n## Notes\r\n\r\nKept.";
        let fresh = started_over(text);
        assert_eq!(
            fresh,
            "# Phase 2: P\r\n\r\n**Status:** In Progress\r\n\r\n## Tasks\r\n\r\n- [ ] **Task 2.1:** One [x]\r\n  - [ ] a part\r\n  - Test: it\r\n- [ ] **Task 2.2:** Two\r\n- [ ] **Task 2.3:** Three\r\n  > BLOCKED: no key.\r\n- [ ] **Task 2.4:** Four\r\n\r\n```\r\n- [x] sample\r\n## Phase Completion Summary\r\n```\r\n\r\n## Phase Completion Summary\r\n\r\n## Notes\r\n\r\nKept."
        );
        assert_eq!(started_over(&fresh), fresh);
    }

    #[test]
    fn odd_fences_and_lists_do_not_keep_a_task_ticked() {
        let after = |before: &str| {
            let text =
                format!("{before}- [x] **Task 1.2:** B\n\n## Phase Completion Summary\n\nBuilt.\n");
            let fresh = started_over(&text);
            assert!(
                fresh.ends_with("- [ ] **Task 1.2:** B\n\n## Phase Completion Summary\n\n"),
                "{fresh}"
            );
        };
        after("  ```npm test```\n");
        after("~~~\n```\n~~~\n");
        after("```\nnever closed\n");
        after("````md\n```\n- [x] sample\n````\n");
        assert_eq!(
            started_over("1. [x] **Task 1.1:** A\n   12. [?] part\n"),
            "1. [ ] **Task 1.1:** A\n   12. [ ] part\n"
        );
        // A task line counts for `specs.mjs` inside a sample too.
        assert_eq!(
            started_over("```\n- [x] **Task 1.1:** A\n```\n"),
            "```\n- [ ] **Task 1.1:** A\n```\n"
        );
        let kept = "- [1] RFC 9110\n- [x](a.md)\n- [ü] b\n-[x] c\n1 [x] d\n";
        assert_eq!(started_over(kept), kept);
    }

    fn outcome(phase: u32, failing: &[&str]) -> PhaseOutcome {
        PhaseOutcome {
            phase,
            result: "passed".into(),
            tests: Some(TestsPart {
                ran: true,
                passed: failing.is_empty(),
                summary: String::new(),
                failing: failing.iter().map(|s| s.to_string()).collect(),
                expected_failures: Vec::new(),
            }),
            ..PhaseOutcome::default()
        }
    }

    #[test]
    fn the_setup_is_made_in_memory_as_the_plan_says() {
        let setup = loop_setup("node x check y");
        assert!(setup.review);
        assert_eq!(setup.review_rounds, 2);
        assert_eq!(setup.fix_mode, FixMode::Smart);
        assert!(setup.commit);
        assert_eq!(setup.on_question, OnQuestion::Guess);
        assert_eq!(setup.after_last, AfterLast::OfferFinalize);
        assert!(!setup.retry_once);
        assert_eq!(setup.silence_minutes, 20);
        assert!(setup.notify_url.is_empty());
        assert!(!setup.notify_phases);
        assert!(!setup.phase_strength);
        assert_eq!(setup.quick_check, "node x check y");
    }

    #[test]
    fn the_prompt_line_names_the_rules_and_then_the_open_failures() {
        let rules = Path::new("C:\\xsi\\runs\\12\\rules.md");
        let plain = prompt_line(rules, false);
        assert!(plain.contains("C:/xsi/runs/12/rules.md"), "{plain}");
        assert!(!plain.contains(OPEN_FAILURES));
        let with = prompt_line(rules, true);
        assert!(with.contains(OPEN_FAILURES), "{with}");
        assert!(!with.contains('\n'));
        assert!(with.chars().count() <= loop_driver::PROMPT_LINE_MAX);
        // A rules path so long the second sentence would not fit: left out.
        let long = PathBuf::from("x".repeat(400));
        assert!(!prompt_line(&long, true).contains(OPEN_FAILURES));
    }

    #[test]
    fn open_failures_leave_out_what_fails_on_main() {
        let main = CheckResult {
            built: true,
            failures: vec!["old test".into()],
            ..CheckResult::default()
        };
        let got = open_failures(
            &outcome(1, &["old test", "new test", "new test", " "]),
            &main,
        );
        assert_eq!(got, vec!["new test".to_string()]);
        assert!(open_failures_text(&got).contains("- new test"));
        assert!(open_failures_text(&[]).contains("None"));
        assert!(!no_longer_builds(&outcome(1, &["new test"]), &main));
        assert!(no_longer_builds(&outcome(1, &[NOT_BUILT]), &main));
        let broken_main = CheckResult {
            built: false,
            ..CheckResult::default()
        };
        assert!(!no_longer_builds(&outcome(1, &[NOT_BUILT]), &broken_main));
    }

    #[test]
    fn warnings_come_from_the_end_detail_and_committed_entries() {
        let mut seen = Seen::default();
        seen.commits.insert(1, "abc".into());
        let mut report = LoopReport::new("specs/x", "now");
        let warning = Finding {
            level: FixLevel::Warning,
            title: "Close the file".into(),
            file: "a.rs".into(),
            reason: None,
        };
        report.entries.push(loop_report::ReportEntry {
            phase: 1,
            left_open: vec![warning.clone()],
            ..loop_report::ReportEntry::default()
        });
        // A phase that never committed: its leftovers are not the run's.
        report.entries.push(loop_report::ReportEntry {
            phase: 2,
            left_open: vec![warning],
            ..loop_report::ReportEntry::default()
        });
        seen.report = Some(report);
        let ended = LoopEnded {
            kind: LoopEndKind::Finished,
            cause: None,
            phase: 1,
            line: String::new(),
            warnings: vec![loop_driver::PhaseWarnings {
                phase: 1,
                warnings: vec![
                    "Warning left: Close the file (a.rs)".into(),
                    "Warning left: Name the timer".into(),
                ],
            }],
            sid: None,
        };
        let rows = leftover_warnings(&seen, Some(&ended));
        let texts: Vec<(u32, &str)> = rows.iter().map(|r| (r.phase, r.text.as_str())).collect();
        assert_eq!(
            texts,
            vec![
                (1, "Warning left: Close the file (a.rs)"),
                (1, "Warning left: Name the timer")
            ]
        );
    }

    #[test]
    fn a_phase_figure_sums_its_agents_only_when_each_gave_one() {
        let figure = |amount: f64| Usage {
            figure: Some(usage::Figure {
                amount,
                unit: "USD".into(),
                is_list_price: true,
            }),
            ..Usage::default()
        };
        let mut seen = Seen::default();
        seen.used.insert(1, (1, figure(1.5)));
        seen.used.insert(2, (1, figure(0.5)));
        seen.used.insert(3, (2, figure(4.0)));
        let one = phase_usage(&seen, 1);
        assert_eq!(one.figure.as_ref().map(|f| f.amount), Some(2.0));
        assert!(one.not_known.is_none());
        seen.used.insert(4, (2, Usage::default()));
        let two = phase_usage(&seen, 2);
        assert!(two.figure.is_none());
        assert!(two.not_known.is_some());
        assert!(phase_usage(&seen, 3).figure.is_none());
    }

    #[test]
    fn a_stop_on_a_critical_is_found_in_the_phase_report() {
        let mut seen = Seen::default();
        let mut stopped = outcome(2, &[]);
        stopped.review = Some(ReviewPart {
            ran: true,
            unfixed: vec![Finding {
                level: FixLevel::Critical,
                title: "Data is lost on save".into(),
                file: "a.rs".into(),
                reason: None,
            }],
            ..ReviewPart::default()
        });
        seen.outcomes.insert(2, stopped);
        let ended = LoopEnded {
            kind: LoopEndKind::Stopped,
            cause: Some("refused"),
            phase: 2,
            line: String::new(),
            warnings: Vec::new(),
            sid: None,
        };
        assert_eq!(
            leftover_criticals(&seen, Some(&ended)),
            vec![(2, "Data is lost on save".to_string())]
        );
    }

    #[test]
    fn a_report_posted_as_the_loop_ended_is_still_read() {
        let page = serde_json::json!({ "loopOutcome": {
            "phase": 2,
            "result": "failed",
            "review": {
                "ran": true,
                "left": { "critical": 1 },
                "unfixed": [{ "level": "critical", "title": "Data is lost on save", "file": "a.rs" }],
            },
        }});
        let read = |sid: &str| (sid == "s2").then(|| page.clone());
        let ended = |sid: Option<&str>| LoopEnded {
            kind: LoopEndKind::Stopped,
            cause: Some("refused"),
            phase: 2,
            line: String::new(),
            warnings: Vec::new(),
            sid: sid.map(str::to_string),
        };
        // The phase's session was seen, its report was not.
        let mut seen = Seen::default();
        seen.sids.insert(2, "s2".into());
        assert!(leftover_criticals(&seen, Some(&ended(None))).is_empty());
        let found = unread_outcome(&seen, Some(&ended(None)), read).unwrap();
        seen.outcomes.insert(found.phase, found);
        assert_eq!(
            leftover_criticals(&seen, Some(&ended(None))),
            vec![(2, "Data is lost on save".to_string())]
        );
        // Already seen: the page is not read again.
        assert!(unread_outcome(&seen, Some(&ended(None)), |_| panic!("read twice")).is_none());
        // Not even the session was seen: the end names it.
        let nothing = Seen::default();
        assert!(unread_outcome(&nothing, Some(&ended(Some("s2"))), read).is_some());
        assert!(unread_outcome(&nothing, Some(&ended(None)), read).is_none());
        // Another phase's report on that page, or no end at all, gives nothing.
        let other = |_: &str| {
            Some(serde_json::json!({ "loopOutcome": { "phase": 1, "result": "passed" } }))
        };
        assert!(unread_outcome(&nothing, Some(&ended(Some("s2"))), other).is_none());
        assert!(unread_outcome(&nothing, None, read).is_none());
    }
}
