//! The driver of a run from its goals to documented phases. For each step it
//! starts the agent, waits for its outcome, then checks the files with
//! Plan2Code's own scripts: a step is done only when the agent ended, said
//! done, and the check passes. Any other outcome is handed back as a
//! [`Failure`], which Phase 9's retry rules weigh; the driver never ends a
//! run itself. Steps that already finished are skipped, so a run that
//! carries on goes on from the last finished one. After every step it
//! compares the person's own folder, moves the branch back when an agent
//! committed (keeping the files), joins the answers and saves a copy of the
//! spec in the run's folder.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use chrono::Utc;
use plan2code_app_lib::agents::Agent;
use plan2code_app_lib::loop_driver::Strength;
use plan2code_app_lib::models::StrengthRow;
use plan2code_app_lib::{board_files, loop_tools};
use serde_json::Value;

use super::answers::{
    self, keep_answers, marks_of, AskPlace, ChallengeRequest, Desk, Group, NotAsked,
};
use super::idea::{self, check_idea, idea_task, load_leftovers, save_leftovers, Picked};
use super::prompts::{fill_rules, first_prompt, strength_of, write_rules, FirstPrompt, Models};
use super::record::{
    read_needs_version, EndKind, Ending, FileGroup, NeedsVersion, RunRecord, RunSummary,
};
use super::retry::{Tried, QUICK_EXIT_SECS};
use super::{Skills, Step, XSI_SPEC_DIR};
use crate::agent_entry::Unattended;
use crate::agent_runner::{self, AgentJob, Outcome, RunContext, RunningJob, Timing};
use crate::checks::{self, CheckResult};
use crate::git;
use crate::guard;
use crate::outside::{self, OutsideChange};
use crate::project_check::BRANCH;
use crate::project_copy::back_on_branch;
use crate::rebuild::keep_commits;
use crate::usage::{self, Usage};

/// The most one step may take; the run's own limit comes from Phase 9.
pub const STEP_LIMIT: Duration = Duration::from_secs(6 * 60 * 60);
/// The most the check for missed marks may take, per try.
pub const MARKS_LIMIT: Duration = Duration::from_secs(10 * 60);
/// The cut's answer, in the copy.
pub const CUT_JSON: &str = "specs/_xsi/cut.json";
/// Where Finalize archives a finished spec.
pub const ARCHIVE_DIR: &str = "specs--completed";
/// The agent's summary of the run, written in the Finalize step.
pub const SUMMARY_JSON: &str = "specs/_xsi/summary.json";
/// The most sentences the summary and each changelog bullet may hold.
pub const SUMMARY_SENTENCES: usize = 3;
pub const CHANGELOG_BULLETS: usize = 3;
/// The most file groups the summary may hold.
pub const SUMMARY_GROUPS: usize = 8;

/* ------------------------------------------------------- the agent seam */

/// One agent start: a working step or a read-only helper.
#[derive(Clone, Debug)]
pub struct StepJob {
    /// The run's step, or none for a helper outside the steps.
    pub step: Option<Step>,
    /// Its name for the screen file (`screens/<name>.raw`).
    pub name: String,
    pub prompt: String,
    pub folder: PathBuf,
    pub read_only: bool,
    /// A helper (the challenger, the check for missed marks, suggestions)
    /// reports through a door entry of its own, so it never ends the step
    /// that is waiting on it.
    pub helper: bool,
    pub strength: Strength,
    pub limit: Duration,
}

/// How an agent start ended.
#[derive(Clone, Debug, PartialEq)]
pub struct StepEnd {
    pub outcome: Outcome,
    /// The reason it gave with `done`.
    pub said: Option<String>,
    pub usage: Option<Usage>,
    /// The end of what it last showed, kept to show at a usage limit.
    pub last_words: Option<String>,
}

impl StepEnd {
    pub fn of(outcome: Outcome) -> StepEnd {
        StepEnd {
            outcome,
            said: None,
            usage: None,
            last_words: None,
        }
    }
}

/// The most of an agent's last words kept.
const LAST_WORDS: usize = 300;

/// The last `LAST_WORDS` characters of `text`, on one line.
pub fn last_words(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = line.chars().count();
    line.chars()
        .skip(count.saturating_sub(LAST_WORDS))
        .collect()
}

/// Starts the agent for a step or a helper. XSI's own is [`RunnerSteps`];
/// tests use a pretend agent.
pub trait StepAgent: Send + Sync {
    /// The full path of `xsi.mjs`.
    fn tool(&self) -> PathBuf;
    fn run(&self, job: &StepJob) -> StepEnd;
    /// The agent's entry names the messages it shows at its usage limit, so
    /// two quick exits are not taken for one (Task 9.3).
    fn knows_limit(&self) -> bool {
        true
    }
    /// The run was asked to stop (Stop, its time limit, something that got
    /// out): no further step starts.
    fn halted(&self) -> bool {
        false
    }
}

/// Typed into the agent right after it starts. Tests drive a pretend agent
/// with it; XSI leaves it empty.
pub type AfterStart = Arc<dyn Fn(&RunningJob, &StepJob) + Send + Sync>;

/// The project's agent through XSI's agent runner.
pub struct RunnerSteps {
    pub agent: Agent,
    /// The run's own entry at the door.
    pub ctx: RunContext,
    pub run_dir: PathBuf,
    pub timing: Timing,
    /// The agent's `unattended` part and strength rows, when not its own.
    pub part: Option<Unattended>,
    pub rows: Option<BTreeMap<String, StrengthRow>>,
    pub after_start: Option<AfterStart>,
    /// Set to stop the run: the agent going ends at once.
    pub halt: Arc<AtomicBool>,
    /// Helpers started so far, for their door entries.
    helpers: Mutex<u32>,
}

impl RunnerSteps {
    pub fn new(agent: Agent, ctx: RunContext, run_dir: PathBuf) -> RunnerSteps {
        RunnerSteps {
            agent,
            ctx,
            run_dir,
            timing: Timing::default(),
            part: None,
            rows: None,
            after_start: None,
            halt: Arc::new(AtomicBool::new(false)),
            helpers: Mutex::new(0),
        }
    }

    fn unattended(&self) -> Unattended {
        self.part
            .clone()
            .unwrap_or_else(|| crate::agent_entry::unattended_for(&self.agent))
    }
}

impl StepAgent for RunnerSteps {
    fn tool(&self) -> PathBuf {
        self.ctx.tool.clone()
    }

    fn knows_limit(&self) -> bool {
        self.unattended()
            .limit
            .and_then(|l| l.messages)
            .is_some_and(|m| m.iter().any(|m| !m.trim().is_empty()))
    }

    fn halted(&self) -> bool {
        self.halt.load(Ordering::SeqCst)
    }

    fn run(&self, job: &StepJob) -> StepEnd {
        let ctx = if job.helper {
            let n = {
                let mut helpers = self.helpers.lock().unwrap_or_else(|p| p.into_inner());
                *helpers += 1;
                *helpers
            };
            let id = format!("{}~helper-{n}", self.ctx.run);
            let keys = self.ctx.door.open_run(&id);
            RunContext {
                door: Arc::clone(&self.ctx.door),
                run: id,
                keys,
                tool: self.ctx.tool.clone(),
            }
        } else {
            self.ctx.clone()
        };
        let agent_job = AgentJob {
            agent: self.agent.clone(),
            strength: job.strength.word().to_string(),
            effort: None,
            prompt: job.prompt.clone(),
            folder: job.folder.clone(),
            read_only: job.read_only,
            extra_env: Vec::new(),
            run_dir: self.run_dir.clone(),
            step: job.name.clone(),
        };
        let started = match (&self.part, &self.rows) {
            (None, None) => agent_runner::start(&agent_job, &ctx),
            (_, rows) => agent_runner::start_with(
                &agent_job,
                &ctx,
                &self.unattended(),
                &rows.clone().unwrap_or_else(|| {
                    plan2code_app_lib::loop_driver::strength_rows_for(&self.agent)
                }),
            ),
        };
        let end = match started {
            Err(why) => StepEnd::of(Outcome::Crashed(why)),
            Ok(running) => {
                let stop = running.stop_handle();
                let over = Arc::new(AtomicBool::new(false));
                let watch = Arc::clone(&over);
                let halt = Arc::clone(&self.halt);
                let limit = job.limit;
                let mut awake = agent_runner::AwakeTime::start();
                // Asked now: an agent that ended has no id anymore.
                let pid = running.process_id();
                agent_runner::note_process(&self.run_dir, pid);
                thread::spawn(move || {
                    while !watch.load(Ordering::SeqCst) {
                        if awake.look() >= limit || halt.load(Ordering::SeqCst) {
                            stop.store(true, Ordering::SeqCst);
                            return;
                        }
                        thread::sleep(Duration::from_millis(200));
                    }
                });
                if let Some(hook) = &self.after_start {
                    hook(&running, job);
                }
                let outcome = agent_runner::wait_for(&running, &self.timing);
                over.store(true, Ordering::SeqCst);
                agent_runner::forget_process(&self.run_dir, pid);
                StepEnd {
                    outcome,
                    said: running.done_reason(),
                    usage: Some(usage::read_usage(&self.agent, &agent_job)),
                    last_words: Some(last_words(&running.screen().plain_tail())),
                }
            }
        };
        if job.helper {
            self.ctx.door.close_run(&ctx.run);
        }
        end
    }
}

/* ------------------------------------------------------------ the checks */

/// The most one skill script may take.
pub const SCRIPT_LIMIT: Duration = Duration::from_secs(60);

/// A script's exit code and its JSON on stdout. Started with no window, no
/// input and a time limit: a script that does not end in time is stopped
/// and reported.
pub fn run_script(script: &Path, args: &[&str], cwd: &Path) -> Result<(i32, Value), String> {
    run_script_within(script, args, cwd, SCRIPT_LIMIT)
}

pub fn run_script_within(
    script: &Path,
    args: &[&str],
    cwd: &Path,
    limit: Duration,
) -> Result<(i32, Value), String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut command = Command::new("node");
    command
        .arg(script)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("node could not start: {e}"))?;
    let mut stdout = child.stdout.take().ok_or("node gave no output")?;
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        bytes
    });
    let began = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if began.elapsed() >= limit => {
                let _ = child.kill();
                let _ = child.wait();
                let name = script
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                return Err(format!(
                    "{name} {} did not finish within {} seconds.",
                    args.first().copied().unwrap_or(""),
                    limit.as_secs()
                ));
            }
            Ok(None) => thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let bytes = reader.join().unwrap_or_default();
    let value = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
    Ok((status.code().unwrap_or(-1), value))
}

fn script(skills: &Skills, skill: &str, name: &str) -> Result<PathBuf, Vec<String>> {
    skills.script(skill, name).ok_or_else(|| {
        vec![format!(
            "The Plan2Code skill script {skill}/scripts/{name} is not installed."
        )]
    })
}

/// The script's own words for a failed check.
fn said_problems(value: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        parts.push(message.to_string());
    }
    for problem in value
        .get("problems")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|p| p.get("level").and_then(Value::as_str) == Some("error"))
        .take(5)
    {
        if let Some(m) = problem.get("message").and_then(Value::as_str) {
            parts.push(m.to_string());
        }
    }
    for check in value
        .get("checks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|c| c.get("pass").and_then(Value::as_bool) == Some(false))
    {
        let id = check.get("id").and_then(Value::as_str).unwrap_or("a check");
        let detail = check.get("detail").and_then(Value::as_str).unwrap_or("");
        parts.push(format!("{id}: {detail}"));
    }
    if parts.is_empty() {
        "the script gave no reason".to_string()
    } else {
        parts.join(" ")
    }
}

/// The spec folders under `specs/`: XSI's own and hidden ones left out.
pub fn spec_folders(copy: &Path) -> BTreeSet<String> {
    std::fs::read_dir(copy.join("specs"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('_') && !name.starts_with('.'))
        .collect()
}

/// Exactly one spec folder may appear: the one Pathfinder made.
pub fn new_spec_folder(
    before: &BTreeSet<String>,
    after: &BTreeSet<String>,
) -> Result<String, Vec<String>> {
    let new: Vec<&String> = after.difference(before).collect();
    match new.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(vec!["No new spec folder appeared under specs/.".into()]),
        many => Err(vec![format!(
            "{} new spec folders appeared under specs/ ({}); exactly one may.",
            many.len(),
            many.iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )]),
    }
}

/// The run's spec folder after a Pathfinder try: the one new folder, else the
/// one an earlier try of the run `begun`, completed by this one. With both,
/// the new one counts and the earlier one goes: it is the run's own.
fn own_spec_folder(
    copy: &Path,
    before: &BTreeSet<String>,
    begun: Option<String>,
) -> Result<String, Vec<String>> {
    let after = spec_folders(copy);
    let Some(begun) = begun.filter(|name| after.contains(name)) else {
        return new_spec_folder(before, &after);
    };
    if after.difference(before).next().is_none() {
        return Ok(begun);
    }
    let new = new_spec_folder(before, &after)?;
    std::fs::remove_dir_all(copy.join("specs").join(&begun))
        .map_err(|e| vec![format!("specs/{begun} could not be removed: {e}")])?;
    Ok(new)
}

/// No spec folder beyond the ones there after Pathfinder.
fn no_further_folder(copy: &Path, folders: &BTreeSet<String>) -> Result<(), Vec<String>> {
    let now = spec_folders(copy);
    let extra: Vec<String> = now.difference(folders).cloned().collect();
    if extra.is_empty() {
        Ok(())
    } else {
        Err(vec![format!(
            "A further spec folder appeared under specs/ ({}); exactly one new one may.",
            extra.join(", ")
        )])
    }
}

/// Pathfinder: the map's gate and lint pass and a plan draft exists.
pub fn check_pathfinder(copy: &Path, skills: &Skills, feature: &str) -> Result<(), Vec<String>> {
    let pathfinder = script(skills, "plan2code-0-pathfinder", "pathfinder.mjs")?;
    let spec = format!("specs/{feature}");
    let mut problems = Vec::new();
    match run_script(&pathfinder, &["gate", &spec], copy) {
        Err(e) => problems.push(e),
        Ok((0, gate)) if gate.get("mechanicalPass").and_then(Value::as_bool) == Some(true) => {
            if gate.get("existingPlanDraft").is_none_or(Value::is_null) {
                problems.push("Pathfinder left no plan draft.".into());
            }
        }
        Ok((_, gate)) => problems.push(format!(
            "pathfinder.mjs gate did not pass: {}",
            said_problems(&gate)
        )),
    }
    match run_script(&pathfinder, &["lint", &spec], copy) {
        Err(e) => problems.push(e),
        Ok((0, _)) => {}
        Ok((_, lint)) => problems.push(format!(
            "pathfinder.mjs lint did not pass: {}",
            said_problems(&lint)
        )),
    }
    let drafts = std::fs::read_dir(copy.join(&spec))
        .into_iter()
        .flatten()
        .flatten()
        .any(|e| {
            let name = e.file_name().to_string_lossy().to_uppercase();
            name.starts_with("PLAN-DRAFT-") && name.ends_with(".MD")
        });
    if !drafts && !problems.iter().any(|p| p.contains("plan draft")) {
        problems.push("Pathfinder left no plan draft.".into());
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(problems)
    }
}

/// Plan: `specs.mjs check-draft` passes and the draft's status is Complete.
pub fn check_plan(copy: &Path, skills: &Skills, feature: &str) -> Result<(), Vec<String>> {
    let specs = script(skills, "plan2code-1-plan", "specs.mjs")?;
    match run_script(&specs, &["check-draft", &format!("specs/{feature}")], copy) {
        Err(e) => Err(vec![e]),
        Ok((0, value)) if value.get("status").and_then(Value::as_str) == Some("Complete") => Ok(()),
        Ok((0, value)) => Err(vec![format!(
            "The plan draft's status is {}, not Complete.",
            value
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("missing")
        )]),
        Ok((_, value)) => Err(vec![format!(
            "specs.mjs check-draft did not pass: {}",
            said_problems(&value)
        )]),
    }
}

/// Document: `specs.mjs check` passes and `status` lists at least one phase.
/// The number of phases.
pub fn check_document(copy: &Path, skills: &Skills, feature: &str) -> Result<usize, Vec<String>> {
    let specs = script(skills, "plan2code-2-document", "specs.mjs")?;
    let spec = format!("specs/{feature}");
    match run_script(&specs, &["check", &spec], copy) {
        Err(e) => return Err(vec![e]),
        Ok((0, _)) => {}
        Ok((_, value)) => {
            return Err(vec![format!(
                "specs.mjs check did not pass: {}",
                said_problems(&value)
            )])
        }
    }
    count_phases(copy, skills, feature)
}

/// The number of phases `specs.mjs status` lists, at least one. It asks for
/// nothing more of the files than that.
fn count_phases(copy: &Path, skills: &Skills, feature: &str) -> Result<usize, Vec<String>> {
    let specs = script(skills, "plan2code-2-document", "specs.mjs")?;
    let spec = format!("specs/{feature}");
    match run_script(&specs, &["status", &spec], copy) {
        Err(e) => Err(vec![e]),
        Ok((0, value)) => {
            let phases = value
                .get("phases")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            if phases == 0 {
                Err(vec!["specs.mjs status lists no phase.".into()])
            } else {
                Ok(phases)
            }
        }
        Ok((_, value)) => Err(vec![format!(
            "specs.mjs status did not run: {}",
            said_problems(&value)
        )]),
    }
}

/* ------------------------------------------------------------- the copies */

pub(crate) fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
        // Links are left out: a copy never reaches outside the run.
    }
    Ok(())
}

/// The run's saved spec copy. A swap cut off before its end left only the old
/// one, which is put back in its place first.
pub(crate) fn saved_specs(run_dir: &Path) -> Result<PathBuf, String> {
    let kept = run_dir.join("specs");
    let old = run_dir.join("specs.old");
    if !kept.exists() && old.exists() {
        std::fs::rename(&old, &kept).map_err(|e| e.to_string())?;
    }
    Ok(kept)
}

/// Save `specs/<feature>/`, `specs/_xsi/` and the answers into the run's
/// `specs/` folder, replacing the earlier copy as a whole: written beside it,
/// then swapped in. A folder the copy no longer has stays as it was last saved.
pub fn save_spec_copy(run_dir: &Path, copy: &Path, feature: Option<&str>) -> Result<(), String> {
    let kept = saved_specs(run_dir)?;
    let new = run_dir.join("specs.new");
    let old = run_dir.join("specs.old");
    let _ = std::fs::remove_dir_all(&new);
    let _ = std::fs::remove_dir_all(&old);
    std::fs::create_dir_all(&new).map_err(|e| e.to_string())?;
    let mut folders = vec![XSI_SPEC_DIR.trim_start_matches("specs/").to_string()];
    if let Some(feature) = feature {
        folders.push(feature.to_string());
    }
    for folder in folders {
        let from = copy.join("specs").join(&folder);
        // Once Finalize archived it, the spec is kept from its new place.
        let archived = copy.join(ARCHIVE_DIR).join(&folder);
        if from.is_dir() {
            copy_tree(&from, &new.join(&folder)).map_err(|e| e.to_string())?;
        } else if archived.is_dir() {
            copy_tree(&archived, &new.join(&folder)).map_err(|e| e.to_string())?;
        } else if kept.join(&folder).is_dir() {
            copy_tree(&kept.join(&folder), &new.join(&folder)).map_err(|e| e.to_string())?;
        }
    }
    for name in ["answers.md", "answers.json"] {
        let from = run_dir.join(name);
        if from.is_file() {
            std::fs::copy(&from, new.join(name)).map_err(|e| e.to_string())?;
        }
    }
    if kept.exists() {
        std::fs::rename(&kept, &old).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&new, &kept).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(&old);
    Ok(())
}

/// Put the run's spec into the person's own `specs/`, on their press, under a
/// new name when one is taken. Returns where it went.
pub fn copy_to_my_project(
    run_dir: &Path,
    record: &RunRecord,
    person: &Path,
) -> Result<PathBuf, String> {
    let feature = record.feature.as_deref().ok_or("This run made no spec.")?;
    let from = saved_specs(run_dir)?.join(feature);
    if !from.is_dir() {
        return Err("This run's spec was not saved.".into());
    }
    let specs = person.join("specs");
    let mut name = feature.to_string();
    let mut n = 1;
    while specs.join(&name).exists() {
        n += 1;
        name = format!("{feature}-{n}");
    }
    let to = specs.join(&name);
    copy_tree(&from, &to).map_err(|e| e.to_string())?;
    Ok(to)
}

/* ------------------------------------------------------------- the driver */

/// A try of a step that did not finish: the run goes on only as the retry
/// rules say.
#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub step: Step,
    pub tried: Tried,
    /// The strength the try ran at.
    pub strength: Strength,
}

impl Failure {
    /// In words, for the record and the log.
    pub fn words(&self) -> String {
        format!(
            "The {} step did not finish: {}",
            self.step.word(),
            self.tried.words()
        )
    }
}

/// Where a run stood when the driver handed it back.
#[derive(Clone, Debug, PartialEq)]
pub enum Reached {
    /// The plan is documented: the build can start.
    Documented { feature: String, phases: usize },
    /// The run should end so (no idea worth doing, too big). The driver does
    /// not end it: `ending::end` does.
    Ended(Ending),
    /// A try failed.
    Failed(Failure),
}

/// Told a step's word the moment it begins (and the build's each time a phase
/// is built), so the line and the window follow at once.
pub type Announce = Arc<dyn Fn(&str) + Send + Sync>;

/// Everything one run needs to go from goals to documented phases.
pub struct Drive<'a> {
    pub home: &'a Path,
    pub record: &'a mut RunRecord,
    /// The project copy every step works in.
    pub copy: &'a Path,
    pub agent: Arc<dyn StepAgent>,
    pub skills: &'a Skills,
    pub models: &'a Models,
    /// The door's desk and the run's id there, for `ask` and `decide`.
    pub desk: Option<(&'a Desk, String)>,
    pub step_limit: Duration,
    pub challenge_limit: Duration,
    /// The person's folder as the last step left it. Noted at the first step
    /// when not given; the caller keeps it for the steps after.
    pub outside_seen: Option<outside::Snapshot>,
    /// Told the step's word the moment a step begins, so the line and the
    /// window follow at once.
    pub announce: Option<Announce>,
}

/// Why a step did not finish, in words for the run.
pub(super) fn outcome_words(outcome: &Outcome) -> String {
    match outcome {
        Outcome::Done => "done".into(),
        Outcome::Failed(why) => format!("the agent gave up: {why}"),
        Outcome::Crashed(why) => why.clone(),
        Outcome::Silent => "the agent showed nothing for too long and gave no signal".into(),
        Outcome::AtLimit { message, .. } => format!("the agent reached its usage limit: {message}"),
        Outcome::Stopped => "the step was stopped".into(),
    }
}

/// Why the driver stopped short: a failed try, or XSI's own trouble.
enum StepError {
    Failed(Failure),
    Xsi(String),
}

impl From<String> for StepError {
    fn from(why: String) -> StepError {
        StepError::Xsi(why)
    }
}

impl Drive<'_> {
    /// Tell the caller `step` began.
    fn tell_step(&self, step: Step) {
        if let Some(announce) = &self.announce {
            announce(step.word());
        }
    }

    fn run_dir(&self) -> PathBuf {
        self.record.dir(self.home)
    }

    fn head(&self) -> Option<String> {
        git::text(self.copy, &["rev-parse", "--verify", "-q", "HEAD"]).ok()
    }

    fn rules_file(&self) -> PathBuf {
        self.run_dir().join(super::prompts::RULES_FILE)
    }

    /// The strength a step starts at: one up after a failed try.
    fn strength_for(&self, step: Step) -> Strength {
        match &self.record.retry {
            Some(note) if note.step == step => note.strength,
            _ => strength_of(&self.record.settings.strengths, step),
        }
    }

    /// What went wrong in the step's last try, for the fresh agent.
    fn retry_for(&self, step: Step) -> Option<String> {
        self.record
            .retry
            .as_ref()
            .filter(|note| note.step == step)
            .map(|note| note.reason.clone())
    }

    /// Where the branch stands now, kept so a run that carries on can check it.
    fn note_branch(&mut self) {
        self.record.branch_at = self.head();
    }

    /// A step that cannot start since the run was asked to stop.
    fn halted(&self, step: Step) -> Option<StepError> {
        self.agent.halted().then(|| {
            StepError::Failed(Failure {
                step,
                tried: Tried::Crashed("The run was stopped.".into()),
                strength: self.strength_for(step),
            })
        })
    }

    fn prompt(&self, step: Step, task: String, retry: Option<String>) -> String {
        let settings = &self.record.settings;
        first_prompt(&FirstPrompt {
            rules: self.rules_file(),
            step: Some(step),
            skill_file: step.skill().map(|s| self.skills.skill_file(s)),
            spec: self.record.feature.as_ref().map(|f| format!("specs/{f}")),
            note: settings.note.clone(),
            off_limits: settings.off_limits_sentences.clone(),
            retry,
            task,
        })
    }

    /// How the run should end: `ending::end` ends it.
    fn ends(&self, kind: EndKind, reason: &str) -> Ending {
        Ending {
            kind,
            reason: reason.to_string(),
            step: self.record.step,
        }
    }

    /// The files of the copy as git sees them, to tell whether a try worked.
    fn files_seen(&self) -> String {
        let status = git::text(
            self.copy,
            &["status", "--porcelain", "--untracked-files=all"],
        )
        .unwrap_or_default();
        format!("{}\n{status}", self.head().unwrap_or_default())
    }

    /// How a try that did not finish looks to the retry rules. A crash within
    /// a minute that changed no file, from an agent whose entry names no
    /// messages it shows at its limit, is a quick exit.
    fn tried(&mut self, step: Step, end: &StepEnd, quick: bool) -> Tried {
        let key = step.word().to_string();
        let tried = match &end.outcome {
            Outcome::AtLimit { message, until } => Tried::AtLimit {
                agent: self.record.settings.agent.clone(),
                said: message.clone(),
                until: until.map(|u| u.with_timezone(&Utc)),
            },
            Outcome::Crashed(_) if quick && !self.agent.knows_limit() => {
                let in_a_row = self.record.quick_exits.get(&key).copied().unwrap_or(0) + 1;
                self.record.quick_exits.insert(key.clone(), in_a_row);
                Tried::QuickExit {
                    agent: self.record.settings.agent.clone(),
                    said: end.last_words.clone().unwrap_or_default(),
                    in_a_row,
                    now: Utc::now(),
                }
            }
            Outcome::Crashed(why) => Tried::Crashed(why.clone()),
            Outcome::Failed(why) => Tried::Crashed(format!("the agent gave up: {why}")),
            Outcome::Silent => Tried::Silent,
            Outcome::Stopped => Tried::Crashed("the step was stopped".into()),
            Outcome::Done => Tried::Crashed("done".into()),
        };
        if !matches!(tried, Tried::QuickExit { .. }) {
            self.record.quick_exits.remove(&key);
        }
        tried
    }

    /// What every step does right after its agent: the copy back on its
    /// branch, commits moved back and the person's folder compared. Why the
    /// step's work cannot be used, when the agent left the copy on another
    /// branch: that branch is left as it is, and a new try starts on `XSI`.
    fn after_agent(&mut self, step: Step, start: Option<&str>) -> Result<Option<String>, String> {
        let elsewhere = back_on_branch(self.copy).err();
        if let (Some(why), Some(start)) = (&elsewhere, start) {
            self.record
                .notes
                .push(format!("In the {} step {why}", step.word()));
            let branch = format!("refs/heads/{BRANCH}");
            let now = git::text(self.copy, &["rev-parse", "--verify", "-q", &branch])
                .map_err(|e| e.to_string())?;
            if now != start {
                let kept = keep_commits(
                    self.copy,
                    &self.record.project,
                    self.record.number,
                    "failed",
                    &now,
                )?;
                if !self.record.kept.contains(&kept) {
                    self.record.kept.push(kept);
                }
                git::git(self.copy, &["update-ref", &branch, start, &now])
                    .map_err(|e| e.to_string())?;
            }
        } else if let (Some(start), Some(now)) = (start, self.head()) {
            if now != start {
                git::git(self.copy, &["reset", "-q", start]).map_err(|e| e.to_string())?;
                self.record.notes.push(format!(
                    "The agent made a commit in the {} step. XSI moved the branch back to where the step started and kept the files.",
                    step.word()
                ));
            }
        }
        self.compare_outside(step);
        Ok(elsewhere)
    }

    /// List what changed in the person's folder. Each step is compared with
    /// the folder as the step before left it, so a change is listed once,
    /// under the step it happened in.
    pub fn compare_outside(&mut self, step: Step) {
        if let Some(before) = self.outside_seen.take() {
            if let Ok(after) = outside::note(&self.record.settings.folder) {
                let mut changes = outside::compare(&before, &after);
                if changes
                    .iter()
                    .any(|c| matches!(c, OutsideChange::RefAdded(_)))
                {
                    // A branch Approve made meanwhile is XSI's own work.
                    let runs = crate::rebuild::load_runs(self.home, &self.record.project);
                    let own: Vec<String> = runs
                        .unwrap_or_default()
                        .into_values()
                        .flat_map(|run| run.stack.approved_branches)
                        .map(|branch| format!("refs/heads/{branch}"))
                        .collect();
                    changes.retain(
                        |c| !matches!(c, OutsideChange::RefAdded(name) if own.contains(name)),
                    );
                }
                for change in changes {
                    let line = format!(
                        "During the {} step: {} Was that you?",
                        step.word(),
                        change.words()
                    );
                    if !self.record.outside.contains(&line) {
                        self.record.outside.push(line);
                    }
                }
                self.outside_seen = Some(after);
            } else {
                self.outside_seen = Some(before);
            }
        }
    }

    /// What every step keeps, whatever its check found: the answers joined,
    /// the places that need the version, a copy of the spec.
    fn keep(&mut self) -> Result<(), String> {
        let joined = keep_answers(
            &self.run_dir(),
            self.copy,
            self.record.feature.as_deref(),
            &self.record.added_marks,
        )?;
        self.record.marks = marks_of(&joined);
        self.record.add_needs_version(read_needs_version(self.copy));
        save_spec_copy(&self.run_dir(), self.copy, self.record.feature.as_deref())?;
        self.record.save(self.home)
    }

    /// Run one step: the agent, the work after it, then the check. Done only
    /// when the agent said done and `check` passes.
    fn step<T>(
        &mut self,
        step: Step,
        task: String,
        check: impl FnOnce(&mut Self) -> Result<T, Vec<String>>,
    ) -> Result<T, StepError> {
        if let Some(halted) = self.halted(step) {
            return Err(halted);
        }
        let tries = self.record.begin(self.home, step, Utc::now())?;
        self.tell_step(step);
        self.step_begun(step, tries, task, check)
    }

    /// `step` for a try already begun in the record.
    fn step_begun<T>(
        &mut self,
        step: Step,
        tries: u32,
        task: String,
        check: impl FnOnce(&mut Self) -> Result<T, Vec<String>>,
    ) -> Result<T, StepError> {
        let start = self.head();
        let strength = self.strength_for(step);
        let job = StepJob {
            step: Some(step),
            name: if tries > 1 {
                format!("{}-{tries}", step.word())
            } else {
                step.word().to_string()
            },
            prompt: self.prompt(step, task, self.retry_for(step)),
            folder: self.copy.to_path_buf(),
            read_only: false,
            helper: false,
            strength,
            limit: self.step_limit,
        };
        let seen_before = self.files_seen();
        let began = Instant::now();
        let end = self.agent.run(&job);
        let quick = began.elapsed().as_secs() < QUICK_EXIT_SECS.unsigned_abs()
            && self.files_seen() == seen_before;
        let elsewhere = self.after_agent(step, start.as_deref())?;
        // The files of another branch are not the run's: nothing of them is kept.
        if elsewhere.is_none() && end.outcome != Outcome::Done {
            self.keep()?;
        }
        if end.outcome != Outcome::Done {
            let tried = self.tried(step, &end, quick);
            self.record.finish(
                self.home,
                step,
                &outcome_words(&end.outcome),
                false,
                end.usage.as_ref(),
                Utc::now(),
            )?;
            return Err(StepError::Failed(Failure {
                step,
                tried,
                strength,
            }));
        }
        self.record.quick_exits.remove(step.word());
        if let Some(why) = elsewhere {
            self.record
                .finish(self.home, step, &why, false, end.usage.as_ref(), Utc::now())?;
            return Err(StepError::Failed(Failure {
                step,
                tried: Tried::Checks(why),
                strength,
            }));
        }
        let began = Instant::now();
        let checked = check(self);
        self.record
            .add_check_time(step, began.elapsed().as_secs_f64());
        self.keep()?;
        match checked {
            Ok(value) => {
                if self.record.retry.as_ref().is_some_and(|n| n.step == step) {
                    self.record.retry = None;
                }
                self.record.finish(
                    self.home,
                    step,
                    "done",
                    true,
                    end.usage.as_ref(),
                    Utc::now(),
                )?;
                Ok(value)
            }
            Err(problems) => {
                let problems = problems.join(" ");
                self.record.finish(
                    self.home,
                    step,
                    &format!("its files did not pass the check: {problems}"),
                    false,
                    end.usage.as_ref(),
                    Utc::now(),
                )?;
                Err(StepError::Failed(Failure {
                    step,
                    tried: Tried::Checks(problems),
                    strength,
                }))
            }
        }
    }

    fn ask_place(&self) -> AskPlace {
        AskPlace {
            run_dir: self.run_dir(),
            folder: self.copy.to_path_buf(),
            agent: Arc::clone(&self.agent),
            strength: self.record.settings.strengths.challenger,
            try_limit: self.challenge_limit,
        }
    }

    /// The check for missed marks, once per run, between Plan and Document.
    fn missed_marks(&mut self) -> Result<(), StepError> {
        if self.record.marks_checked {
            // The short step it led to did not finish: it goes again with
            // the same challenges, which are never asked twice.
            if let Some(task) = self
                .record
                .marks_task
                .clone()
                .filter(|_| !self.record.done.contains(&Step::Marks))
            {
                let feature = self.record.feature.clone().unwrap_or_default();
                let skills = self.skills.clone();
                let copy = self.copy.to_path_buf();
                return self.step(Step::Marks, task, move |_| {
                    check_plan(&copy, &skills, &feature)
                });
            }
            return Ok(());
        }
        let feature = self.record.feature.clone().unwrap_or_default();
        let found = match self.record.marks_found.clone() {
            // Cut off among its challenges: the same rows again.
            Some(found) => found,
            None => match self.look_for_missed_marks(&feature)? {
                Some(found) => found,
                None => {
                    self.record.marks_checked = true;
                    self.record.marks_check_failed = true;
                    self.record
                        .notes
                        .push("The list of answers was not checked for missed marks: the check gave no answer twice.".into());
                    self.record.save(self.home)?;
                    return Ok(());
                }
            },
        };
        if found.is_empty() {
            self.record.marks_checked = true;
            self.record.save(self.home)?;
            return Ok(());
        }
        self.record.marks_found = Some(found.clone());
        self.record.save(self.home)?;
        let place = self.ask_place();
        let mut lines = Vec::new();
        for (row, mark) in &found {
            let asked = answers::challenge(
                &place,
                ChallengeRequest {
                    step: row.step.clone(),
                    question: row.question.clone(),
                    options: vec![row.answer.clone()],
                    pick: row.answer.clone(),
                    reasons: row.why.clone(),
                    mark: mark.clone(),
                },
            );
            let reply = match asked {
                Ok(reply) => reply,
                // Stopped, or at its limit: this challenge and the rest wait
                // for the run to carry on.
                Err(NotAsked::Halted) => {
                    return Err(self
                        .halted(Step::Marks)
                        .unwrap_or_else(|| StepError::Xsi("The run was stopped.".into())))
                }
                Err(NotAsked::AtLimit(end)) => {
                    let tried = self.tried(Step::Marks, &end, false);
                    return Err(StepError::Failed(Failure {
                        step: Step::Marks,
                        tried,
                        strength: self.strength_for(Step::Marks),
                    }));
                }
                Err(NotAsked::Error(why)) => return Err(StepError::Xsi(why)),
            };
            lines.push(match &reply.answer {
                Some(a) => format!(
                    "- \"{}\" ({}): marked \"{mark}\". Challenge {} ({}): {} Better: {}",
                    row.question,
                    row.step,
                    reply.number,
                    a.strength.word(),
                    a.argument,
                    a.better
                ),
                None => format!(
                    "- \"{}\" ({}): marked \"{mark}\". Challenge {}: not challenged.",
                    row.question, row.step, reply.number
                ),
            });
        }
        for (row, mark) in found {
            self.record.added_marks.insert(row.question, mark);
        }
        let task = format!(
            "XSI found choices in the list of answers that should have been marked, and challenged each one:
{}

For each challenge that was answered, weigh it and record your decision once with the decide command from the rules. Set the row's Check this cell in ANSWERS.md to its mark, followed by \"challenge <number>\" (or \"not challenged\"). When a decision changes an answer, change the plan draft in specs/{feature}/ to match and keep its status Complete. Change nothing else, and do not run Document.",
            lines.join("\n")
        );
        self.record.marks_task = Some(task.clone());
        self.record.marks_checked = true;
        self.record.marks_found = None;
        self.record.save(self.home)?;
        let skills = self.skills.clone();
        let copy = self.copy.to_path_buf();
        self.step(Step::Marks, task, move |_| {
            check_plan(&copy, &skills, &feature)
        })
    }

    /// The rows whose mark is missing, with the mark each should have. `None`
    /// when the check gave no answer twice.
    #[allow(clippy::type_complexity)]
    fn look_for_missed_marks(
        &mut self,
        feature: &str,
    ) -> Result<Option<Vec<(answers::AnswerRow, String)>>, StepError> {
        let joined = keep_answers(
            &self.run_dir(),
            self.copy,
            Some(feature),
            &self.record.added_marks,
        )?;
        let unmarked: Vec<&answers::JoinedRow> = joined
            .iter()
            .filter(|j| j.mark.is_empty() && matches!(j.group, Group::Choice | Group::Routine))
            .collect();
        let mut found: Vec<(answers::AnswerRow, String)> = Vec::new();
        let mut checked = unmarked.is_empty();
        if !unmarked.is_empty() {
            let done = agent_runner::done_command(&self.agent.tool());
            let prompt = marks_prompt(&unmarked, &done);
            for attempt in 1..=2 {
                let job = StepJob {
                    step: Some(Step::Marks),
                    name: format!("marks-check-{attempt}"),
                    prompt: prompt.clone(),
                    folder: self.copy.to_path_buf(),
                    read_only: true,
                    helper: true,
                    strength: strength_of(&self.record.settings.strengths, Step::Marks),
                    limit: MARKS_LIMIT,
                };
                let end = self.agent.run(&job);
                // Stopped, or at its limit: the check waits, and runs when the
                // run carries on.
                if let Some(halted) = self.halted(Step::Marks) {
                    return Err(halted);
                }
                if matches!(end.outcome, Outcome::AtLimit { .. }) {
                    let tried = self.tried(Step::Marks, &end, false);
                    return Err(StepError::Failed(Failure {
                        step: Step::Marks,
                        tried,
                        strength: self.strength_for(Step::Marks),
                    }));
                }
                let named = match (&end.outcome, end.said.as_deref()) {
                    (Outcome::Done, Some(said)) => parse_marks(said, unmarked.len()),
                    _ => None,
                };
                if let Some(named) = named {
                    found = named
                        .into_iter()
                        .map(|(n, mark)| (unmarked[n - 1].row.clone(), mark))
                        .collect();
                    checked = true;
                    break;
                }
            }
        }
        Ok(checked.then_some(found))
    }

    /// The one cut: the plan is shortened to a first piece worth having by
    /// itself; the rest becomes a leftover. `Ok(false)`: there is no such
    /// piece, and the run is too big.
    fn cut(&mut self, phases: usize) -> Result<Result<(), String>, StepError> {
        let feature = self.record.feature.clone().unwrap_or_default();
        let limit = self.record.settings.limits.phases;
        let task = format!(
            "The plan in specs/{feature}/ came out at {phases} phases; this project's limit is {limit}. Shorten the plan draft to a first piece that is worth having by itself and fits in {limit} phases, and keep its status Complete. Then write {CUT_JSON} as {{\"piece\": true, \"rest\": \"the part cut off, as an idea in a sentence or two\"}}. When no such piece exists, change nothing and write {{\"piece\": false, \"reason\": \"why\"}}. Do not run Document."
        );
        let skills = self.skills.clone();
        let copy = self.copy.to_path_buf();
        let f = feature.clone();
        let answer = self.step(Step::Cut, task, move |_| {
            let text = std::fs::read_to_string(copy.join(CUT_JSON))
                .map_err(|_| vec![format!("{CUT_JSON} is missing.")])?;
            let value: Value = serde_json::from_str(&text)
                .map_err(|e| vec![format!("{CUT_JSON} does not read: {e}")])?;
            match value.get("piece").and_then(Value::as_bool) {
                Some(true) => {
                    let rest = value
                        .get("rest")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if rest.is_empty() {
                        return Err(vec![format!("{CUT_JSON} names no rest.")]);
                    }
                    check_plan(&copy, &skills, &f)?;
                    Ok(Ok(rest))
                }
                Some(false) => Ok(Err(value
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or("No first piece is worth having by itself.")
                    .to_string())),
                None => Err(vec![format!(
                    "{CUT_JSON} does not say whether there is a piece."
                )]),
            }
        })?;
        self.record.cut = true;
        // Document goes again on the shortened plan.
        self.record.done.retain(|s| *s != Step::Document);
        let rest = match answer {
            Ok(rest) => rest,
            Err(why) => {
                self.record.save(self.home)?;
                return Ok(Err(why));
            }
        };
        let mut leftovers = load_leftovers(self.home, &self.record.project)?;
        leftovers.keep_cut_rest(
            &rest,
            self.record.goal.as_deref().unwrap_or(""),
            self.record.idea.as_deref().unwrap_or(""),
            self.record.number,
        );
        save_leftovers(self.home, &self.record.project, &leftovers)?;
        // Document writes the overview and the phase files afresh.
        let folder = self.copy.join("specs").join(&feature);
        let _ = std::fs::remove_file(folder.join("overview.md"));
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name.starts_with("phase-") && name.ends_with(".md") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        self.record.notes.push(format!(
            "The plan came out at {phases} phases, over the limit of {limit}: it was cut to a first piece, and the rest was kept as a leftover."
        ));
        self.record.save(self.home)?;
        Ok(Ok(()))
    }

    fn document(&mut self, feature: &str, folders: &BTreeSet<String>) -> Result<usize, StepError> {
        let skills = self.skills.clone();
        let copy = self.copy.to_path_buf();
        let f = feature.to_string();
        let folders = folders.clone();
        self.step(
            Step::Document,
            format!("Document the complete plan draft in specs/{feature}/."),
            move |_| {
                no_further_folder(&copy, &folders)?;
                check_document(&copy, &skills, &f)
            },
        )
    }

    fn drive_steps(&mut self) -> Result<Reached, StepError> {
        if self.outside_seen.is_none() {
            self.outside_seen = outside::note(&self.record.settings.folder).ok();
        }
        let commit = self.head().unwrap_or_default();

        // The idea.
        if !self.record.done.contains(&Step::Idea) {
            let leftovers = load_leftovers(self.home, &self.record.project)?;
            let task = idea_task(&self.record.settings, &leftovers, &commit);
            let run_dir = self.run_dir();
            let settings = self.record.settings.clone();
            let copy = self.copy.to_path_buf();
            let (listed, at) = (leftovers.ended, commit.clone());
            let picked = self.step(Step::Idea, task, move |_| {
                check_idea(&copy, &run_dir, &settings, &listed, &at)
            })?;
            let file = match &picked {
                Picked::Idea { file, .. } | Picked::Nothing { file, .. } => file.clone(),
            };
            // Read again: the person may have deleted or moved one meanwhile.
            let mut leftovers = load_leftovers(self.home, &self.record.project)?;
            leftovers.take_idea_step(
                &file,
                self.record.number,
                &self.record.settings.goals,
                &commit,
            );
            save_leftovers(self.home, &self.record.project, &leftovers)?;
            match picked {
                Picked::Nothing { reason, .. } => {
                    return Ok(Reached::Ended(
                        self.ends(EndKind::NothingWorthDoing, &reason),
                    ));
                }
                Picked::Idea { idea, .. } => {
                    self.record.idea = Some(idea.text.clone());
                    self.record.goal = Some(idea.goal.clone());
                    self.record.save(self.home)?;
                }
            }
        }

        // Pathfinder: exactly one new spec folder.
        let feature = match self.record.feature.clone() {
            Some(feature) if self.record.done.contains(&Step::Pathfinder) => feature,
            _ => {
                let folders = spec_folders(self.copy);
                // The folder an earlier try of this run made and left unfinished.
                let begun = self.record.feature.clone();
                let skills = self.skills.clone();
                let copy = self.copy.to_path_buf();
                let feature = self.step(
                    Step::Pathfinder,
                    format!("Start from the idea note in {}.", idea::IDEA_MD),
                    move |drive| {
                        let feature = own_spec_folder(
                            &copy,
                            &folders,
                            begun.filter(|b| folders.contains(b)),
                        )?;
                        drive.record.feature = Some(feature.clone());
                        check_pathfinder(&copy, &skills, &feature)?;
                        Ok(feature)
                    },
                )?;
                self.record.save(self.home)?;
                feature
            }
        };

        // Plan, and every step after it: no further spec folder.
        let known = spec_folders(self.copy);
        if !self.record.done.contains(&Step::Plan) {
            let folders = known.clone();
            let skills = self.skills.clone();
            let copy = self.copy.to_path_buf();
            let f = feature.clone();
            self.step(
                Step::Plan,
                format!("Start from the plan draft Pathfinder left in specs/{feature}/."),
                move |_| {
                    no_further_folder(&copy, &folders)?;
                    check_plan(&copy, &skills, &f)
                },
            )?;
        }

        self.missed_marks()?;

        let mut phases = if self.record.done.contains(&Step::Document) {
            // Counted again from the saved files. Once the build began, its
            // agents write in them too: words of theirs that Document's check
            // refuses must not cost the run its finished phases.
            let count = if self.record.build.base.is_some() {
                count_phases
            } else {
                check_document
            };
            count(self.copy, self.skills, &feature).map_err(|problems| {
                StepError::Failed(Failure {
                    step: Step::Document,
                    tried: Tried::Checks(problems.join(" ")),
                    strength: self.strength_for(Step::Document),
                })
            })?
        } else {
            self.document(&feature, &known)?
        };
        let limit = self.record.settings.limits.phases as usize;
        // The limit is on the plan. A phase an agent added while building must
        // not shorten a plan that is half built, or end its run as too big.
        if self.record.build.base.is_none() && phases > limit {
            if self.record.cut {
                let reason = format!(
                    "After one cut the plan still needs {phases} phases, over the limit of {limit}."
                );
                return Ok(Reached::Ended(self.ends(EndKind::TooBig, &reason)));
            }
            match self.cut(phases)? {
                Err(why) => {
                    let reason = format!("The plan needs {phases} phases, over the limit of {limit}, and cannot be cut: {why}");
                    return Ok(Reached::Ended(self.ends(EndKind::TooBig, &reason)));
                }
                Ok(()) => {
                    phases = self.document(&feature, &known)?;
                    if phases > limit {
                        let reason = format!("After one cut the plan still needs {phases} phases, over the limit of {limit}.");
                        return Ok(Reached::Ended(self.ends(EndKind::TooBig, &reason)));
                    }
                }
            }
        }
        Ok(Reached::Documented { feature, phases })
    }

    /// Let the door answer the run's `ask` and `decide`. It stays open after
    /// these steps, for the build and Finalize; the run's end closes it.
    pub fn open_desk(&self) {
        if let Some((desk, id)) = &self.desk {
            desk.open(id, self.ask_place());
        }
    }

    /// Take the run from its goals, or from its last finished step, to
    /// documented phases. An `Err` is XSI's own trouble (a file it could not
    /// write); a step that did not finish is a [`Reached::Failed`].
    pub fn drive(&mut self) -> Result<Reached, String> {
        let rules = fill_rules(&self.agent.tool(), self.models)?;
        write_rules(&self.run_dir(), &rules)?;
        self.open_desk();
        match self.drive_steps() {
            Ok(reached) => Ok(reached),
            Err(StepError::Failed(failure)) => Ok(Reached::Failed(failure)),
            Err(StepError::Xsi(why)) => Err(why),
        }
    }
}

/* ---------------------------------------------- after the last phase */

/// How the project's checks came out after the last phase (Task 8.6).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AfterChecks {
    /// No check fails that passes on main.
    Passed,
    /// New failures were fixed by one fresh agent; `commit` is XSI's commit
    /// of the fix, when it changed anything.
    Fixed { commit: Option<String> },
}

/// The first sentences of `text`, at most `most`, each ending where a `.`,
/// `!` or `?` is followed by a space or the end.
pub fn sentences(text: &str) -> Vec<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = Vec::new();
    let mut start = 0;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    for (i, (at, c)) in chars.iter().enumerate() {
        let ends =
            matches!(c, '.' | '!' | '?') && chars.get(i + 1).is_none_or(|(_, next)| *next == ' ');
        if ends {
            let end = at + c.len_utf8();
            let sentence = text[start..end].trim();
            if !sentence.is_empty() {
                out.push(sentence.to_string());
            }
            start = end;
        }
    }
    let rest = text[start..].trim();
    if !rest.is_empty() {
        out.push(rest.to_string());
    }
    out
}

/// `specs/_xsi/summary.json` as the agent wrote it.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SummaryFile {
    pub summary: String,
    pub changelog: Vec<String>,
    pub breaks: bool,
    pub breaks_how: String,
    pub version_places: Vec<NeedsVersion>,
    pub different: String,
    pub where_to_look: String,
    pub groups: Vec<FileGroup>,
}

/// The summary file, or what is wrong with it.
pub fn read_summary(copy: &Path) -> Result<SummaryFile, String> {
    let text = std::fs::read_to_string(copy.join(SUMMARY_JSON))
        .map_err(|_| format!("{SUMMARY_JSON} is missing."))?;
    let file: SummaryFile = serde_json::from_str(&text)
        .map_err(|e| format!("{SUMMARY_JSON} is not the JSON asked for ({e})."))?;
    let mut problems = Vec::new();
    let said = sentences(&file.summary);
    if said.is_empty() {
        problems.push("its summary is empty".to_string());
    } else if said.len() > SUMMARY_SENTENCES {
        problems.push(format!(
            "its summary has {} sentences, at most {SUMMARY_SENTENCES} are wanted",
            said.len()
        ));
    }
    if file.changelog.len() > CHANGELOG_BULLETS {
        problems.push(format!(
            "it has {} changelog bullets, at most {CHANGELOG_BULLETS} are wanted",
            file.changelog.len()
        ));
    }
    if file.changelog.iter().any(|b| b.trim().is_empty()) {
        problems.push("a changelog bullet is empty".to_string());
    }
    if file.changelog.iter().any(|b| sentences(b).len() > 1) {
        problems.push("a changelog bullet is longer than one sentence".to_string());
    }
    if file.breaks && file.breaks_how.trim().is_empty() {
        problems.push("it says something breaks but not what".to_string());
    }
    for (key, text) in [
        ("different", &file.different),
        ("whereToLook", &file.where_to_look),
    ] {
        let count = sentences(text).len();
        if count > SUMMARY_SENTENCES {
            problems.push(format!(
                "its {key} has {count} sentences, at most {SUMMARY_SENTENCES} are wanted"
            ));
        }
    }
    if file.groups.len() > SUMMARY_GROUPS {
        problems.push(format!(
            "it has {} file groups, at most {SUMMARY_GROUPS} are wanted",
            file.groups.len()
        ));
    }
    if problems.is_empty() {
        Ok(file)
    } else {
        Err(format!("In {SUMMARY_JSON}, {}.", problems.join("; ")))
    }
}

/// The first `SUMMARY_SENTENCES` sentences of `text`, joined.
fn cut_sentences(text: &str) -> String {
    sentences(text)
        .into_iter()
        .take(SUMMARY_SENTENCES)
        .collect::<Vec<_>>()
        .join(" ")
}

/// The summary cut to size: the first sentences of each text.
pub fn cut_summary(file: &SummaryFile, fallback: &str) -> RunSummary {
    let mut summary = sentences(&file.summary)
        .into_iter()
        .take(SUMMARY_SENTENCES)
        .collect::<Vec<_>>()
        .join(" ");
    if summary.is_empty() {
        summary = fallback.to_string();
    }
    RunSummary {
        summary,
        changelog: file
            .changelog
            .iter()
            .filter_map(|b| sentences(b).into_iter().next())
            .take(CHANGELOG_BULLETS)
            .collect(),
        breaks: file.breaks,
        breaks_how: sentences(&file.breaks_how)
            .into_iter()
            .take(SUMMARY_SENTENCES)
            .collect::<Vec<_>>()
            .join(" "),
        different: cut_sentences(&file.different),
        where_to_look: cut_sentences(&file.where_to_look),
        groups: file
            .groups
            .iter()
            .filter_map(|g| {
                let files: Vec<String> = g
                    .files
                    .iter()
                    .map(|f| f.trim().to_string())
                    .filter(|f| !f.is_empty())
                    .collect();
                let name: String = g.name.trim().chars().take(40).collect();
                (!name.is_empty() && !files.is_empty()).then(|| FileGroup {
                    name,
                    line: sentences(&g.line).into_iter().next().unwrap_or_default(),
                    files,
                })
            })
            .take(SUMMARY_GROUPS)
            .collect(),
    }
}

/// Finalize's check: the spec moved to `specs--completed/`, its status reads
/// there, and its overview holds the completion summary.
pub fn check_finalize(copy: &Path, skills: &Skills, feature: &str) -> Result<String, Vec<String>> {
    let archived = format!("{ARCHIVE_DIR}/{feature}");
    let mut problems = Vec::new();
    if copy.join("specs").join(feature).exists() {
        problems.push(format!(
            "specs/{feature}/ is still there: the spec was not archived."
        ));
    }
    match std::fs::read_to_string(copy.join(&archived).join("overview.md")) {
        Err(_) => problems.push(format!("{archived}/overview.md is missing.")),
        Ok(text) => {
            if !text.lines().any(|line| {
                line.trim_end()
                    .eq_ignore_ascii_case("## Completion Summary")
            }) {
                problems.push(format!(
                    "{archived}/overview.md holds no ## Completion Summary."
                ));
            }
        }
    }
    if problems.is_empty() {
        let specs = script(skills, "plan2code-4-finalize", "specs.mjs")?;
        match run_script(&specs, &["status", &archived], copy) {
            Err(e) => problems.push(e),
            Ok((0, value)) if value.get("ok").and_then(Value::as_bool) == Some(true) => {}
            Ok((_, value)) => problems.push(format!(
                "specs.mjs status did not read the archived spec: {}",
                said_problems(&value)
            )),
        }
    }
    if problems.is_empty() {
        Ok(archived)
    } else {
        Err(problems)
    }
}

/// The task of the Finalize step.
pub fn finalize_task(feature: &str) -> String {
    format!(
        "Run /plan2code-4-finalize specs/{feature}/overview.md in the terminal, with nobody there.\n\
         Fix what its review finds. Skip every part that commits, pushes, sends feedback or changes the changelog.\n\
         Archive the spec with its own script, so it ends in {ARCHIVE_DIR}/{feature}/ with the completion summary in its overview.\n\
         Then write {SUMMARY_JSON}, one JSON object:\n\
         - \"summary\": two or three sentences on what changed, in plain words that make sense by themselves to someone who never saw this run;\n\
         - \"changelog\": up to three one-sentence bullets for the people who use the project;\n\
         - \"breaks\": true when something breaks for existing users, with \"breaksHow\" saying what;\n\
         - \"different\": one to three sentences on what is different for someone using the project now, in plain words;\n\
         - \"whereToLook\": one to three sentences on where a person should look first to judge the change (a screen, a command, a file);\n\
         - \"groups\": the files this run changed, grouped by area, as [{{ \"name\": \"<a short name for the area>\", \"line\": \"<one plain sentence on what changed there>\", \"files\": [\"<path from the project's root>\"] }}], every changed file in exactly one group, at most {SUMMARY_GROUPS} groups;\n\
         - \"versionPlaces\": the places that need the coming version, as {{ \"file\", \"place\", \"what\" }}, like needs-version.json.\n\
         Write no version number and no changelog entry anywhere else."
    )
}

/// The subject of XSI's last commit: the idea on one line, at most 100
/// characters, cut at a word.
pub fn commit_subject(idea: Option<&str>, feature: Option<&str>) -> String {
    let line = idea
        .map(|i| i.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|i| !i.is_empty())
        .unwrap_or_else(|| format!("Finish {}", feature.unwrap_or("the run")));
    let line = line.trim_end_matches(['.', ' ']).to_string();
    if line.chars().count() <= 100 {
        return line;
    }
    let mut out = String::new();
    for word in line.split(' ') {
        if out.chars().count() + word.chars().count() + 1 > 100 {
            break;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    if out.is_empty() {
        line.chars().take(100).collect()
    } else {
        out
    }
}

/// The line that names XSI in a commit, when the project's switch is on.
pub fn built_by_line(number: u32) -> String {
    format!("Built by XSI, run {number}")
}

/// XSI's last commit message: the subject, the summary, the goal, and the
/// line naming XSI unless the project's switch is off. Nothing from the
/// person's note and no rejected idea.
pub fn last_commit_message(record: &RunRecord) -> String {
    let mut message = commit_subject(record.idea.as_deref(), record.feature.as_deref());
    if let Some(summary) = record
        .summary
        .as_ref()
        .filter(|s| !s.summary.trim().is_empty())
    {
        message.push_str(&format!("\n\n{}", summary.summary.trim()));
    }
    if let Some(goal) = record.goal.as_deref().filter(|g| !g.trim().is_empty()) {
        message.push_str(&format!("\n\nGoal: {}", goal.trim()));
    }
    if record.settings.commit_line {
        message.push_str(&format!("\n\n{}", built_by_line(record.number)));
    }
    message.push('\n');
    message
}

/// How long XSI's own commits may take, the project's hooks included.
pub const COMMIT_LIMIT: Duration = Duration::from_secs(10 * 60);

/// Stage every change but `left_out` and commit it with `message`. `None`
/// when nothing was staged and `allow_empty` is off.
pub fn commit_changes(
    copy: &Path,
    message: &str,
    left_out: &[&str],
    allow_empty: bool,
) -> Result<Option<String>, String> {
    let mut add = vec!["add".to_string(), "-A".into(), "--".into(), ".".into()];
    for path in left_out {
        // Git refuses an add whose exclude names a path the project ignores
        // (a project may ignore `specs/`), and an ignored path is never added.
        if copy.join(path).exists()
            && !git::yes(copy, &["check-ignore", "-q", "--", path]).unwrap_or(false)
        {
            add.push(format!(":(exclude){path}"));
        }
    }
    // A board is never XSI's to commit, not even one already in the index.
    add.push(board_files::EXCLUDE.into());
    // Never onto a branch of the person's.
    back_on_branch(copy)?;
    git::git(copy, &add).map_err(|e| e.to_string())?;
    if let Some(run) = loop_tools::git_unstage_boards(copy).filter(|run| !run.ok) {
        return Err(format!(
            "The canvas boards could not be left out of the commit: {}",
            run.output.trim()
        ));
    }
    let staged = !git::yes(copy, &["diff", "--cached", "--quiet"]).map_err(|e| e.to_string())?;
    if !staged && !allow_empty {
        return Ok(None);
    }
    let mut args = vec!["commit", "-q", "-F", "-"];
    if !staged {
        args.push("--allow-empty");
    }
    let before = loop_tools::git_head_now(copy)?;
    let done = git::git_with(
        copy,
        &args,
        &git::Options::limit(COMMIT_LIMIT).with_stdin(message.as_bytes().to_vec()),
    );
    // One of the project's hooks may have staged a board since.
    let clean = loop_tools::keep_boards_out(copy, before.as_deref(), allow_empty, COMMIT_LIMIT);
    let _ = loop_tools::git_unstage_boards(copy);
    clean.map_err(|e| format!("The commit was refused: {e}"))?;
    done.map_err(|e| format!("The commit was refused: {e}"))?;
    git::text(copy, &["rev-parse", "HEAD"])
        .map(Some)
        .map_err(|e| e.to_string())
}

/// What a fix of the checks may never touch in its commit: the specs, which
/// the last commit takes.
const NOT_IN_FIX: [&str; 2] = ["specs", ARCHIVE_DIR];

impl Drive<'_> {
    /// Put changed canvas boards back before a commit, and note it on the run.
    fn put_back_boards(&mut self) -> Result<(), String> {
        let names = guard::put_back_boards(self.copy, &self.record.settings)?;
        self.record.note_boards(&names);
        Ok(())
    }

    fn checks_output(&self, name: &str) -> PathBuf {
        self.run_dir().join(format!("{name}.txt"))
    }

    /// The project's checks, timed against `step`.
    fn timed_checks(&mut self, step: Step, name: &str) -> CheckResult {
        let began = Instant::now();
        let result =
            checks::run_checks(self.copy, &self.record.settings, &self.checks_output(name));
        self.record
            .add_check_time(step, began.elapsed().as_secs_f64());
        result
    }

    /// After the last phase: run the project's checks once and compare with
    /// main. New failures go to one fresh agent with the list and the rule
    /// never to weaken a check; the guard runs and XSI commits what it fixed.
    /// A new failure that remains, or a broken rule, is a failed try.
    pub fn check_after_build(
        &mut self,
        on_main: &CheckResult,
    ) -> Result<Result<AfterChecks, Failure>, String> {
        if let Some(StepError::Failed(failure)) = self.halted(Step::Checks) {
            return Ok(Err(failure));
        }
        let tries = self.record.begin(self.home, Step::Checks, Utc::now())?;
        self.tell_step(Step::Checks);
        let result = self.timed_checks(Step::Checks, "checks-after-build");
        let began = Instant::now();
        let found = checks::new_failures(
            self.copy,
            &self.record.settings,
            &result,
            on_main,
            &self.checks_output("checks-after-build"),
        );
        self.record
            .add_check_time(Step::Checks, began.elapsed().as_secs_f64());
        for name in &found.flaky {
            if !self.record.build.flaky.contains(name) {
                self.record.build.flaky.push(name.clone());
            }
        }
        if found.counted.is_empty() {
            self.note_branch();
            self.record
                .finish(self.home, Step::Checks, "done", true, None, Utc::now())?;
            return Ok(Ok(AfterChecks::Passed));
        }
        // The same try goes on with the fix: one fresh agent.
        let list = found.counted.clone();
        let mut task = String::from(
            "The project's checks were run once after the last phase. These checks pass on main and fail now:\n",
        );
        for name in &list {
            task.push_str(&format!("- {name}\n"));
        }
        task.push_str(&format!(
            "Make them pass by fixing the code. Never weaken, skip or delete a check, a test or a rule to make it pass. The check command is: {}\n",
            self.record.settings.check_command.trim()
        ));
        let on_main = on_main.clone();
        let fixed = self.step_begun(Step::Checks, tries, task, move |drive| {
            // Timed once, by `step_begun`, as every step's check is.
            let again = checks::run_checks(
                drive.copy,
                &drive.record.settings,
                &drive.checks_output("checks-after-fix"),
            );
            let left = checks::new_failures(
                drive.copy,
                &drive.record.settings,
                &again,
                &on_main,
                &drive.checks_output("checks-after-fix"),
            );
            drive.record.build.failures_left = left.counted.clone();
            if left.counted.is_empty() {
                Ok(())
            } else {
                Err(vec![format!(
                    "these new failures remain: {}.",
                    left.counted.join(", ")
                )])
            }
        });
        match fixed {
            // Done only once the fix is committed: a run cut off before that
            // fixes the checks again.
            Ok(()) => self.record.done.retain(|s| *s != Step::Checks),
            Err(StepError::Failed(failure)) => return Ok(Err(failure)),
            Err(StepError::Xsi(why)) => return Err(why),
        }
        let Some(base) = self.record.build.base.clone() else {
            return Err("The build's first commit is not known.".into());
        };
        self.put_back_boards()?;
        let guard = guard::check_copy(self.copy, &self.record.settings, &base)?;
        if !guard.passed() {
            // The step goes again: it did not finish after all.
            self.record.done.retain(|s| *s != Step::Checks);
            self.record.save(self.home)?;
            return Ok(Err(Failure {
                step: Step::Checks,
                tried: Tried::RuleBroken(format!(
                    "The fix of the checks broke a rule. {}",
                    guard.line()
                )),
                strength: self.strength_for(Step::Checks),
            }));
        }
        let mut message = String::from("Make the checks pass again after the build\n");
        if self.record.settings.commit_line {
            message.push_str(&format!("\n{}\n", built_by_line(self.record.number)));
        }
        let commit = commit_changes(self.copy, &message, &NOT_IN_FIX, false)?;
        if let Some(commit) = &commit {
            self.record.commits.push(commit.clone());
            self.record.build.last_commit = Some(commit.clone());
        }
        self.note_branch();
        self.record.done.push(Step::Checks);
        self.record.save(self.home)?;
        Ok(Ok(AfterChecks::Fixed { commit }))
    }

    /// Finalize, as one more step with nobody there: done when the spec is in
    /// `specs--completed/` with its completion summary. The same step writes
    /// the summary; a summary that is empty or too long is refused once, then
    /// cut to its first sentences.
    pub fn finalize(&mut self) -> Result<Result<RunSummary, Failure>, String> {
        let Some(feature) = self.record.feature.clone() else {
            return Err("The run has no spec folder to finalize.".into());
        };
        let skills = self.skills.clone();
        let copy = self.copy.to_path_buf();
        let f = feature.clone();
        let archived = self.step(Step::Finalize, finalize_task(&feature), move |_| {
            check_finalize(&copy, &skills, &f)
        });
        let archived = match archived {
            Ok(archived) => archived,
            Err(StepError::Failed(failure)) => return Ok(Err(failure)),
            Err(StepError::Xsi(why)) => return Err(why),
        };
        self.record.build.archived = Some(archived);
        let file = match read_summary(self.copy) {
            Ok(file) => file,
            Err(problem) => {
                // Refused once: the same step is asked to put it right.
                let job = StepJob {
                    step: Some(Step::Finalize),
                    name: "finalize-summary".into(),
                    prompt: self.prompt(
                        Step::Finalize,
                        format!("Only put {SUMMARY_JSON} right; change nothing else. {problem}"),
                        Some(problem.clone()),
                    ),
                    folder: self.copy.to_path_buf(),
                    read_only: false,
                    helper: false,
                    strength: self.strength_for(Step::Finalize),
                    limit: self.step_limit,
                };
                // A second try of the step, kept like any other: its time,
                // its usage, and a commit it made moved back.
                self.record.begin(self.home, Step::Finalize, Utc::now())?;
                self.tell_step(Step::Finalize);
                let start = self.head();
                let end = self.agent.run(&job);
                if let Some(why) = self.after_agent(Step::Finalize, start.as_deref())? {
                    self.record.done.retain(|s| *s != Step::Finalize);
                    self.record.finish(
                        self.home,
                        Step::Finalize,
                        &why,
                        false,
                        end.usage.as_ref(),
                        Utc::now(),
                    )?;
                    return Ok(Err(Failure {
                        step: Step::Finalize,
                        tried: Tried::Checks(why),
                        strength: self.strength_for(Step::Finalize),
                    }));
                }
                self.record.finish(
                    self.home,
                    Step::Finalize,
                    "put the summary right",
                    true,
                    end.usage.as_ref(),
                    Utc::now(),
                )?;
                self.record
                    .notes
                    .push(format!("The summary was refused once: {problem}"));
                read_summary(self.copy).unwrap_or_else(|_| {
                    std::fs::read_to_string(self.copy.join(SUMMARY_JSON))
                        .ok()
                        .and_then(|text| serde_json::from_str::<SummaryFile>(&text).ok())
                        .unwrap_or_default()
                })
            }
        };
        let fallback = format!(
            "XSI built this: {}.",
            self.record
                .idea
                .clone()
                .unwrap_or_else(|| feature.clone())
                .trim_end_matches('.')
        );
        let summary = cut_summary(&file, &fallback);
        self.record.add_needs_version(
            file.version_places
                .into_iter()
                .filter(|p| !p.file.trim().is_empty())
                .collect(),
        );
        self.record.add_needs_version(read_needs_version(self.copy));
        self.record.summary = Some(summary.clone());
        save_spec_copy(&self.run_dir(), self.copy, Some(&feature))?;
        self.record.save(self.home)?;
        Ok(Ok(summary))
    }

    /// XSI's last commit, from what Finalize left: the changelog and version
    /// lines put back, the guard run, then one commit with the subject, the
    /// summary and the goal, made even when nothing changed. XSI's own folder
    /// stays out of it.
    pub fn last_commit(&mut self) -> Result<Result<String, Failure>, String> {
        let Some(base) = self.record.build.base.clone() else {
            return Err("The build's first commit is not known.".into());
        };
        let put_back = guard::put_back_version_lines(self.copy, &self.record.settings, &base)?;
        if !put_back.is_empty() {
            let files: Vec<&str> = put_back.iter().map(|p| p.file.as_str()).collect();
            self.record.notes.push(format!(
                "XSI put back the changelog and version lines Finalize left in {}.",
                files.join(", ")
            ));
        }
        self.put_back_boards()?;
        let own = format!("{XSI_SPEC_DIR}/");
        let changed: Vec<guard::Changed> = guard::changed_files(self.copy)?
            .into_iter()
            .filter(|c| !c.path.starts_with(&own))
            .collect();
        let mut broken = guard::rules(self.copy, &self.record.settings, &changed);
        for one in guard::rules_in_commits(self.copy, &self.record.settings, &base)? {
            if !broken.contains(&one) {
                broken.push(one);
            }
        }
        if !broken.is_empty() {
            let words: Vec<String> = broken.iter().map(guard::Broken::words).collect();
            // What Finalize left broke a rule: Finalize goes again.
            self.record.done.retain(|s| *s != Step::Finalize);
            self.record.save(self.home)?;
            return Ok(Err(Failure {
                step: Step::Finalize,
                tried: Tried::RuleBroken(format!(
                    "XSI's last commit was not made: {}",
                    words.join(" ")
                )),
                strength: self.strength_for(Step::Finalize),
            }));
        }
        let message = last_commit_message(self.record);
        let commit = commit_changes(self.copy, &message, &[XSI_SPEC_DIR], true)?
            .ok_or("The last commit was not made.")?;
        self.record.commits.push(commit.clone());
        self.record.build.final_commit = Some(commit.clone());
        self.record.build.last_commit = Some(commit.clone());
        self.note_branch();
        self.record.save(self.home)?;
        Ok(Ok(commit))
    }
}

/// The read-only helper's prompt for missed marks.
pub fn marks_prompt(rows: &[&answers::JoinedRow], done: &str) -> String {
    let mut out = String::from(
        "You check another agent's list of answers. Only read: do not change any file. Below are the rows it left unmarked. A row should have been marked when at least one of these is true:
- changes what people see or do: someone using the finished project would notice the difference between the pick and the next best one.
- hard to undo: going back later would break saved data, files or commands people already use.
- a guess: the idea, AGENTS.md, the person's note and the code are all silent, and the agent had to pick.
- a new package: it adds a library, a crate or a module from a package registry.
Read the project's files where they bear on a row. Name only rows that should have been marked; never remove a mark.

The rows:
",
    );
    for (i, j) in rows.iter().enumerate() {
        out.push_str(&format!(
            "{}. [{}] {} -> {} (why: {})\n",
            i + 1,
            j.row.step,
            j.row.question,
            j.row.answer,
            j.row.why
        ));
    }
    out.push_str(&format!(
        "\nAnswer by running this command by itself, once, as the last thing you do, with your answer as its reason:\n{done}\nThe reason names each row that should have been marked as MARK <row number>: <which of the reasons, in a few words>, one after another, or is just NONE when no row should have been. {}\n",
        super::PLAIN_REASON
    ));
    out
}

/// The rows the check named: their numbers (1 up to `count`) and marks.
/// `None` when the answer says neither which rows nor NONE.
pub fn parse_marks(text: &str, count: usize) -> Option<Vec<(usize, String)>> {
    let parts = super::labeled_parts(text, &["mark"]);
    if parts.is_empty() {
        let word = text.trim().trim_end_matches('.').to_lowercase();
        return (word == "none").then(Vec::new);
    }
    let mut found: Vec<(usize, String)> = Vec::new();
    for part in parts {
        let mark = part.value.trim().to_string();
        if let Some(n) = part.number.filter(|n| (1..=count).contains(n)) {
            if !mark.is_empty() && !found.iter().any(|(m, _)| *m == n) {
                found.push((n, mark));
            }
        }
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_that_does_not_end_in_time_is_stopped() {
        let dir = std::env::temp_dir().join(format!("xsi script limit {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let slow = dir.join("slow.mjs");
        std::fs::write(&slow, "setTimeout(() => {}, 60000);\n").unwrap();
        let why =
            run_script_within(&slow, &["gate"], &dir, Duration::from_millis(500)).unwrap_err();
        assert!(why.contains("slow.mjs gate did not finish"), "{why}");
        let quick = dir.join("quick.mjs");
        std::fs::write(
            &quick,
            "console.log(JSON.stringify({ok:true})); process.exit(4);\n",
        )
        .unwrap();
        let (code, value) = run_script(&quick, &[], &dir).unwrap();
        assert_eq!(code, 4);
        assert_eq!(value["ok"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn summary_in(tag: &str, json: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi summary {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("specs/_xsi")).unwrap();
        std::fs::write(dir.join(SUMMARY_JSON), json).unwrap();
        dir
    }

    #[test]
    fn an_old_summary_passes_and_cuts_to_empty_new_parts() {
        let dir = summary_in(
            "old",
            r#"{"summary":"It did a thing.","changelog":["One."]}"#,
        );
        let file = read_summary(&dir).unwrap();
        let cut = cut_summary(&file, "fallback");
        assert_eq!(cut.summary, "It did a thing.");
        assert!(cut.different.is_empty() && cut.where_to_look.is_empty());
        assert!(cut.groups.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_full_summary_is_carried_over_and_an_empty_group_is_dropped() {
        let dir = summary_in(
            "full",
            r#"{"summary":"S.","different":"It is faster. Really. Yes. No.","whereToLook":"Open the tab.",
               "groups":[{"name":" Code ","line":"Changed it. More.","files":["a.rs"," ","b.rs"]},
                         {"name":"","line":"x","files":["c.rs"]},
                         {"name":"Docs","line":"x","files":[]}]}"#,
        );
        // More than three sentences is reported once; the file is then put right.
        let problem = read_summary(&dir).unwrap_err();
        assert!(
            problem.contains("its different has 4 sentences"),
            "{problem}"
        );
        std::fs::write(
            dir.join(SUMMARY_JSON),
            r#"{"summary":"S.","different":"It is faster.","whereToLook":"Open the tab.",
               "groups":[{"name":" Code ","line":"Changed it. More.","files":["a.rs"," ","b.rs"]},
                         {"name":"","line":"x","files":["c.rs"]},
                         {"name":"Docs","line":"x","files":[]}]}"#,
        )
        .unwrap();
        let cut = cut_summary(&read_summary(&dir).unwrap(), "fallback");
        assert_eq!(cut.different, "It is faster.");
        assert_eq!(cut.where_to_look, "Open the tab.");
        assert_eq!(cut.groups.len(), 1);
        assert_eq!(cut.groups[0].name, "Code");
        assert_eq!(cut.groups[0].line, "Changed it.");
        assert_eq!(cut.groups[0].files, vec!["a.rs", "b.rs"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn more_than_eight_groups_are_reported() {
        let group = r#"{"name":"G","line":"x.","files":["a"]}"#;
        let json = format!(r#"{{"summary":"S.","groups":[{}]}}"#, [group; 9].join(","));
        let dir = summary_in("many", &json);
        let problem = read_summary(&dir).unwrap_err();
        assert!(problem.contains("it has 9 file groups"), "{problem}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn one_new_spec_folder_and_no_more() {
        let set = |names: &[&str]| names.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>();
        assert_eq!(
            new_spec_folder(&set(&["a"]), &set(&["a", "b"])).unwrap(),
            "b"
        );
        assert!(new_spec_folder(&set(&["a"]), &set(&["a"])).is_err());
        let two = new_spec_folder(&set(&[]), &set(&["b", "c"])).unwrap_err();
        assert!(two[0].contains("2 new spec folders"), "{two:?}");
    }

    #[test]
    fn missed_marks_are_read_by_number() {
        let found = parse_marks("MARK 2: hard to undo MARK 9: x MARK 2: again MARK 1:", 3).unwrap();
        assert_eq!(found, vec![(2, "hard to undo".to_string())]);
        assert_eq!(parse_marks("NONE", 3).unwrap(), vec![]);
        assert_eq!(parse_marks(" none. ", 3).unwrap(), vec![]);
        assert!(parse_marks("I could not tell.", 3).is_none());
    }

    #[test]
    fn the_spec_copy_is_replaced_whole() {
        let base = std::env::temp_dir().join(format!("xsi spec copy {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let copy = base.join("copy");
        let run = base.join("run");
        std::fs::create_dir_all(copy.join("specs/_xsi")).unwrap();
        std::fs::create_dir_all(copy.join("specs/share")).unwrap();
        std::fs::create_dir_all(&run).unwrap();
        std::fs::write(copy.join("specs/_xsi/idea.md"), "idea").unwrap();
        save_spec_copy(&run, &copy, None).unwrap();
        assert!(run.join("specs/_xsi/idea.md").is_file());
        assert!(!run.join("specs/share").exists());
        std::fs::write(copy.join("specs/share/overview.md"), "plan").unwrap();
        std::fs::write(run.join("answers.md"), "answers").unwrap();
        std::fs::remove_file(copy.join("specs/_xsi/idea.md")).unwrap();
        save_spec_copy(&run, &copy, Some("share")).unwrap();
        assert!(run.join("specs/share/overview.md").is_file());
        assert!(run.join("specs/answers.md").is_file());
        // Replaced as a whole: a file gone from the copy is gone here too.
        assert!(!run.join("specs/_xsi/idea.md").exists());
        // The whole folder gone (its work left the branch): the save stays.
        std::fs::rename(copy.join("specs/share"), base.join("aside")).unwrap();
        save_spec_copy(&run, &copy, Some("share")).unwrap();
        assert!(run.join("specs/share/overview.md").is_file());
        std::fs::rename(base.join("aside"), copy.join("specs/share")).unwrap();
        assert!(!run.join("specs.new").exists() && !run.join("specs.old").exists());
        // A swap cut off before its end keeps the old copy.
        std::fs::rename(run.join("specs"), run.join("specs.old")).unwrap();
        save_spec_copy(&run, &copy, Some("share")).unwrap();
        assert!(run.join("specs/share/overview.md").is_file());

        let record = RunRecord {
            feature: Some("share".into()),
            ..RunRecord::default()
        };
        let person = base.join("person");
        std::fs::create_dir_all(person.join("specs/share")).unwrap();
        let to = copy_to_my_project(&run, &record, &person).unwrap();
        assert_eq!(to, person.join("specs/share-2"));
        assert!(to.join("overview.md").is_file());
        let again = copy_to_my_project(&run, &record, &person).unwrap();
        assert_eq!(again, person.join("specs/share-3"));
        assert!(copy_to_my_project(&run, &RunRecord::default(), &person).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
