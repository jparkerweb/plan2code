//! Push and wait for checks: what the app does itself for a task with a
//! `Loop:` line, after the phase's commit.
//!
//! `CheckWait` is a state machine the loop's watcher steps, about every two
//! seconds: look up the pull request, push the feature branch, start the named
//! workflow, find its run, wait for the result. Each step makes at most one
//! call to the host's tool, only when its timer is due, so Stop now is never
//! far away and no agent session is open meanwhile. Reading the tool's answers
//! is in pure functions. Everything that is not a clean green ends in a
//! `StopCause`; nothing here cancels or reruns a run, merges, or forces a push.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::{DateTime, SubsecRound, Utc};
use serde_json::Value;

use crate::hosts::{self, HostEntry};
use crate::loop_commit::{self, first_line, Prepared};
use crate::loop_driver::{is_trunk, write_atomic, HostProblem, StopCause};
use crate::loop_line::{self, LoopTask};
use crate::loop_report::{ChecksPart, ChecksResult, ResumePart};
use crate::loop_tools::{self, ToolRun};

// ------------------------------------------------------- reading an answer

/// What a host tool's exit says, by the host entry's own numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExitKind {
    Ok,
    Pending,
    Canceled,
    SignedOut,
    /// Offline, rate limited or unclear: worth the same call again.
    Retry,
    /// The program could not be found.
    Missing,
}

pub fn exit_kind(entry: &HostEntry, run: &ToolRun) -> ExitKind {
    let exit = &entry.exit;
    match run.code {
        None if run.output.ends_with(loop_tools::NOT_INSTALLED) => ExitKind::Missing,
        Some(code) if code == exit.ok => ExitKind::Ok,
        Some(code) if code == exit.pending => ExitKind::Pending,
        Some(code) if code == exit.canceled => ExitKind::Canceled,
        Some(code) if code == exit.signed_out => ExitKind::SignedOut,
        _ => ExitKind::Retry,
    }
}

/// The first JSON value that begins a line of `text`: the tool may print a hint
/// beside its answer.
fn json_in(text: &str) -> Option<Value> {
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        if line.starts_with(['[', '{']) {
            let first = serde_json::Deserializer::from_str(&text[at..])
                .into_iter::<Value>()
                .next();
            if let Some(Ok(value)) = first {
                return Some(value);
            }
        }
        at += line.len();
    }
    None
}

/// One run of a workflow.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunRef {
    pub id: u64,
    pub url: String,
}

/// Which run a hand start made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RunMatch {
    One(RunRef),
    None,
    Many(Vec<RunRef>),
    Unreadable(String),
}

/// The run whose address the hand start printed.
fn printed_run(printed: &str) -> Option<RunRef> {
    printed.split_whitespace().find_map(|word| {
        let (_, id) = word.rsplit_once("/actions/runs/")?;
        Some(RunRef {
            id: id.parse().ok()?,
            url: word.to_string(),
        })
    })
}

/// The run a hand start made: the one whose address it printed, else the only
/// one of the list on this branch and commit, started by hand, not older than
/// `after`. Two that fit are `Many`, never a guess.
pub fn match_runs(
    printed: &str,
    list_json: &str,
    branch: &str,
    sha: &str,
    after: DateTime<Utc>,
) -> RunMatch {
    if let Some(run) = printed_run(printed) {
        return RunMatch::One(run);
    }
    let Some(Value::Array(list)) = json_in(list_json) else {
        return RunMatch::Unreadable(list_json.trim().to_string());
    };
    // The host's times are whole seconds.
    let after = after.trunc_subsecs(0);
    let mut found: Vec<RunRef> = list
        .iter()
        .filter(|run| {
            run["headBranch"].as_str() == Some(branch)
                && run["headSha"].as_str() == Some(sha)
                && run["event"].as_str() == Some("workflow_dispatch")
                && run["createdAt"]
                    .as_str()
                    .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
                    .is_some_and(|at| at >= after)
        })
        .filter_map(|run| {
            Some(RunRef {
                id: run["databaseId"].as_u64()?,
                url: run["url"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect();
    match found.len() {
        0 => RunMatch::None,
        1 => RunMatch::One(found.remove(0)),
        _ => RunMatch::Many(found),
    }
}

/// One check, its state as `pass`, `fail`, `pending`, `skipping` or `cancel`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Check {
    pub name: String,
    pub bucket: String,
    pub link: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChecksRead {
    /// `counted` are the checks that had to be green, `seen` the others with
    /// their buckets.
    Green {
        counted: Vec<String>,
        seen: Vec<(String, String)>,
    },
    Red {
        failed: Vec<String>,
    },
    Canceled,
    Pending,
    /// A check that counts is not there, and nothing runs that could add it.
    Empty,
}

/// Whether the check called `name` counts: every one does with no `jobs` named;
/// else a job by its name, or one of its matrix (`app (windows-latest)`).
fn counts(name: &str, jobs: &[String]) -> bool {
    jobs.is_empty()
        || jobs.iter().any(|job| {
            name.strip_prefix(job.as_str())
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(" ("))
        })
}

fn has_job(checks: &[Check], jobs: &[String]) -> bool {
    checks.iter().any(|check| counts(&check.name, jobs))
}

/// The checks read as one answer. Every job named must be there: one that is
/// not is still to come while anything runs, else it never came.
pub fn read_checks(checks: &[Check], jobs: &[String]) -> ChecksRead {
    let (counted, others): (Vec<&Check>, Vec<&Check>) =
        checks.iter().partition(|check| counts(&check.name, jobs));
    let is = |bucket: &'static str| move |check: &&&Check| check.bucket == bucket;
    let names = |list: Vec<&&Check>| -> Vec<String> {
        list.into_iter().map(|check| check.name.clone()).collect()
    };
    if counted.is_empty() {
        // A named job can still appear while the jobs before it run.
        return if others.iter().any(|check| check.bucket == "pending") {
            ChecksRead::Pending
        } else {
            ChecksRead::Empty
        };
    }
    let failed = names(counted.iter().filter(is("fail")).collect());
    if !failed.is_empty() {
        return ChecksRead::Red { failed };
    }
    if counted.iter().any(|check| check.bucket == "cancel") {
        return ChecksRead::Canceled;
    }
    let missing = jobs
        .iter()
        .any(|job| !has_job(checks, std::slice::from_ref(job)));
    if missing && !checks.iter().any(|check| check.bucket == "pending") {
        return ChecksRead::Empty;
    }
    if missing {
        return ChecksRead::Pending;
    }
    if !counted
        .iter()
        .all(|check| matches!(check.bucket.as_str(), "pass" | "skipping"))
    {
        return ChecksRead::Pending;
    }
    // A skipped job is no reason to wait, but only what ran is called green.
    let passed = names(counted.iter().filter(is("pass")).collect());
    ChecksRead::Green {
        counted: if passed.is_empty() {
            names(counted.iter().collect())
        } else {
            passed
        },
        seen: others
            .iter()
            .map(|check| (check.name.clone(), check.bucket.clone()))
            .collect(),
    }
}

/// The checks in a pull request's `prChecks` answer.
pub fn checks_from_pr(json: &str) -> Result<Vec<Check>, String> {
    let Some(Value::Array(list)) = json_in(json) else {
        return Err(json.trim().to_string());
    };
    let text = |check: &Value, key: &str| check[key].as_str().map(str::to_string);
    list.iter()
        .map(|check| {
            Some(Check {
                name: text(check, "name")?,
                bucket: text(check, "bucket")?,
                link: text(check, "link").unwrap_or_default(),
            })
        })
        .collect::<Option<Vec<Check>>>()
        .ok_or_else(|| json.trim().to_string())
}

/// The jobs in a run's `runView` answer, as checks.
pub fn checks_from_run(json: &str) -> Result<Vec<Check>, String> {
    let bad = || json.trim().to_string();
    let run = json_in(json).ok_or_else(bad)?;
    let link = run["url"].as_str().unwrap_or("");
    run["jobs"]
        .as_array()
        .ok_or_else(bad)?
        .iter()
        .map(|job| {
            let bucket = match job["conclusion"].as_str().unwrap_or("") {
                "" => "pending",
                "success" | "neutral" => "pass",
                "skipped" => "skipping",
                "cancelled" => "cancel",
                _ => "fail",
            };
            Some(Check {
                name: job["name"].as_str()?.to_string(),
                bucket: bucket.to_string(),
                link: link.to_string(),
            })
        })
        .collect::<Option<Vec<Check>>>()
        .ok_or_else(bad)
}

/// A check's link leads to one job; the run is what comes before `/job/`.
pub fn run_url_from_link(link: &str) -> String {
    link.split_once("/job/")
        .map_or(link, |(run, _)| run)
        .to_string()
}

/// The address of the run the first of `names` belongs to.
fn address_of(checks: &[Check], names: &[String]) -> Option<String> {
    checks
        .iter()
        .find(|check| names.contains(&check.name) && !check.link.is_empty())
        .map(|check| run_url_from_link(&check.link))
}

// --------------------------------------------------------- the Notes line

/// What the checks belong to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    PullRequest(u64),
    HandStart(String),
}

/// "ubuntu, windows, macos": the matrix part of each name without `-latest`,
/// or the bare name of a check that has none. Each once, in order.
fn systems(counted: &[String]) -> String {
    let mut all: Vec<String> = Vec::new();
    for name in counted {
        let part = name
            .split_once(" (")
            .and_then(|(_, rest)| rest.strip_suffix(')'))
            .unwrap_or(name)
            .replace("-latest", "");
        if !all.contains(&part) {
            all.push(part);
        }
    }
    all.join(", ")
}

/// The line a clean green leaves in the phase's Notes, built only from the
/// run's own data.
#[allow(clippy::too_many_arguments)]
pub fn notes_line(
    date: &str,
    run_url: &str,
    source: &Source,
    branch: &str,
    short_sha: &str,
    counted: &[String],
    jobs: &[String],
    seen: &[(String, String)],
) -> String {
    let from = match source {
        Source::PullRequest(pr) => format!("PR #{pr}"),
        Source::HandStart(file) => format!("hand start {file}"),
    };
    let mut line = format!(
        "- Checks green {date}: {run_url} · {from} · {branch} @ {short_sha} · {} green",
        systems(counted)
    );
    if !jobs.is_empty() {
        line.push_str(&format!(" ({})", jobs.join(", ")));
    }
    for (name, bucket) in seen.iter().filter(|(_, bucket)| bucket != "pass") {
        let word = if bucket == "fail" { "red" } else { bucket };
        line.push_str(&format!(" · also seen: {name} {word}"));
    }
    line
}

// ------------------------------------------------------------- the stages

/// The calls a wait makes, so a test can answer them on its own clock.
pub trait HostIo {
    fn git_remote_url(&self) -> Option<String>;
    fn git_remote_head(&self, branch: &str) -> Result<Option<String>, String>;
    fn git_unpushed(&self, branch: &str) -> Result<Vec<String>, String>;
    fn git_push(&self, branch: &str) -> ToolRun;
    fn host_run(&self, entry: &HostEntry, args: &[String]) -> ToolRun;
}

/// How long one call to the host's tool may take. Short, so Stop now pressed
/// during one is seen within seconds; a call cut off is tried again.
pub const POLL_LIMIT: Duration = Duration::from_secs(10);

/// The real calls, in a project's folder.
pub struct ProjectIo<'a>(pub &'a Path);

impl HostIo for ProjectIo<'_> {
    fn git_remote_url(&self) -> Option<String> {
        loop_tools::git_remote_url(self.0, "origin")
    }
    fn git_remote_head(&self, branch: &str) -> Result<Option<String>, String> {
        loop_tools::git_remote_head(self.0, branch)
    }
    fn git_unpushed(&self, branch: &str) -> Result<Vec<String>, String> {
        loop_tools::git_unpushed(self.0, branch)
    }
    fn git_push(&self, branch: &str) -> ToolRun {
        loop_tools::git_push(self.0, branch)
    }
    fn host_run(&self, entry: &HostEntry, args: &[String]) -> ToolRun {
        loop_tools::host_run(self.0, entry, args, POLL_LIMIT)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Lookup,
    Push,
    HandStart,
    Find,
    Wait,
    Done,
}

/// A clean green: everything the Notes line is built from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GreenRun {
    pub run_url: String,
    pub source: Source,
    pub counted: Vec<String>,
    pub seen: Vec<(String, String)>,
    pub pushed: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepResult {
    Waiting,
    Green(GreenRun),
    /// The cause, and what the tool printed (empty when it said nothing).
    Stopped(StopCause, String),
}

/// One `Loop:` task's push and wait. Lives on the running record only.
#[derive(Clone, Debug)]
pub struct CheckWait {
    pub(crate) stage: Stage,
    /// When the wait began, and when it was last looked at.
    pub started: Instant,
    last_look: Instant,
    deadline: Instant,
    /// How long the wait may take, for the words of a timeout.
    minutes: u32,
    /// Since when every call has failed.
    retry_since: Option<Instant>,
    next_call: Instant,
    /// Until when a run, or a pull request's checks, may still show up.
    find_until: Option<Instant>,
    run: Option<RunRef>,
    pr: Option<u64>,
    /// The commits the push sent, newest first.
    pub(crate) pushed: Vec<String>,
    pub(crate) task: LoopTask,
    pub(crate) branch: String,
    /// The commit whose checks count.
    pub(crate) sha: String,
    dispatched_at: Option<DateTime<Utc>>,
    /// The host's entry, looked up from the remote unless it is given.
    pub(crate) entry: Option<HostEntry>,
    /// `github.com/owner/repo` of origin, empty when it has no such address.
    remote: Option<String>,
    is_pushed: bool,
    /// What the hand start printed, and whether it said it failed. It is never
    /// run again: a call that failed may still have started the run.
    printed: String,
    start_failed: bool,
    /// The pull request shows the pushed commit, so its checks are this one's.
    head_seen: bool,
    /// The last look was green too (pull request checks only).
    green_once: bool,
    /// The last look found no check that counts, or there was no look yet.
    none_seen: bool,
    /// The jobs named that the last look did not show.
    missing: Vec<String>,
    /// The started run is over.
    run_ended: bool,
    /// The host answered at least once in this stage.
    looked: bool,
    /// The page to look at: the run's, or the pull request's before that.
    url: String,
    /// The last failed call: the program and what it said.
    failure: Option<(String, String)>,
    /// The same checks were red when the loop stopped, and nothing has changed
    /// since as far as the looks so far show.
    red_before: bool,
    /// The same for checks that had gone wrong in any way: commits made since
    /// go first on the next Continue, however this wait ends.
    went_wrong: bool,
    /// The wait before this one, while its commit is still the last one pushed.
    before: Option<ChecksPart>,
}

/// A stopped wait that Continue building picks up again.
#[derive(Clone, Debug)]
pub struct ResumeWait {
    pub phase: u32,
    pub part: ChecksPart,
    /// The open task, as its line reads now.
    pub task: LoopTask,
    /// The phase's row from `specs.mjs status`.
    pub entry: Value,
    /// `HEAD`, and the branch's commit on the remote.
    pub local: String,
    pub remote: String,
    /// The checks had gone wrong and there are commits since: they go first.
    pub new_work: bool,
}

fn minutes(n: u64) -> Duration {
    Duration::from_secs(n * 60)
}

impl CheckWait {
    pub fn new(
        task: LoopTask,
        branch: String,
        sha: String,
        wait_minutes: u32,
        now: Instant,
    ) -> CheckWait {
        CheckWait {
            stage: Stage::Lookup,
            started: now,
            last_look: now,
            deadline: now + minutes(u64::from(wait_minutes)),
            minutes: wait_minutes,
            retry_since: None,
            next_call: now,
            find_until: None,
            run: None,
            pr: None,
            pushed: Vec::new(),
            task,
            branch,
            sha,
            dispatched_at: None,
            entry: None,
            remote: None,
            is_pushed: false,
            printed: String::new(),
            start_failed: false,
            head_seen: false,
            green_once: false,
            none_seen: true,
            missing: Vec::new(),
            run_ended: false,
            looked: false,
            url: String::new(),
            failure: None,
            red_before: false,
            went_wrong: false,
            before: None,
        }
    }

    /// Pick a stopped wait up again: on the run it had found, on the hand start
    /// it had made (never made again for the same commit), or on the pull
    /// request. With new work after a red, everything starts over with a push.
    pub fn resume(at: &ResumeWait, wait_minutes: u32, now: Instant) -> CheckWait {
        let part = &at.part;
        let saved = &part.resume;
        // The line may name another workflow by now: what ran was not that one.
        let same = at.task.workflow == saved.workflow;
        let started = saved.dispatched_at.as_deref().filter(|_| same);
        let run = saved.run_id.filter(|_| same && at.task.workflow.is_some());
        let sha = if at.new_work {
            &at.local
        } else if run.is_some() || started.is_some() {
            &saved.head
        } else {
            &at.remote
        };
        let mut wait = CheckWait::new(
            at.task.clone(),
            part.branch.clone(),
            sha.clone(),
            wait_minutes,
            now,
        );
        if at.new_work {
            wait.before = Some(part.clone());
            return wait;
        }
        wait.is_pushed = true;
        wait.pushed.clone_from(&part.pushed);
        wait.red_before = same && (part.result == ChecksResult::Red || saved.red);
        wait.went_wrong = same && part.went_wrong();
        // Without a stage of its own to go to, `Lookup` finds the way: the pull
        // request's checks, or the hand start that was never made.
        if let Some(id) = run {
            let url = part.run_url.clone();
            wait.url.clone_from(&url);
            wait.run = Some(RunRef { id, url });
            wait.stage = Stage::Wait;
        } else if started.is_some() {
            wait.stage = Stage::Find;
        }
        wait.dispatched_at = started
            .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            .map(|at| at.with_timezone(&Utc));
        wait
    }

    /// Whether a red now is the one the loop stopped on before.
    pub fn still_red(&self) -> bool {
        self.red_before
    }

    /// What the report keeps of this wait, ended with `result`; `url` is the
    /// address the end itself names, when it does.
    pub fn part(&self, result: ChecksResult, url: Option<&str>, failed: &[String]) -> ChecksPart {
        let waited_seconds = self.last_look.duration_since(self.started).as_secs();
        if let Some(before) = self.before.as_ref().filter(|_| !self.is_pushed) {
            // The new commits never got out: what the remote holds, and what was
            // known of it, still stands, and Continue building pushes first.
            return ChecksPart {
                result,
                waited_seconds,
                failed_jobs: Vec::new(),
                resume: ResumePart {
                    push_first: true,
                    ..before.resume.clone()
                },
                ..before.clone()
            };
        }
        let short = |sha: &String| -> String { sha.chars().take(7).collect() };
        ChecksPart {
            result,
            waited_seconds,
            branch: self.branch.clone(),
            pushed: if self.is_pushed {
                self.pushed.iter().map(short).collect()
            } else {
                Vec::new()
            },
            source: match &self.task.workflow {
                Some(file) => format!("hand start {file}"),
                None => "pull request checks".to_string(),
            },
            run_url: url
                .filter(|url| !url.is_empty())
                .unwrap_or(&self.url)
                .to_string(),
            task: self.task.id.clone(),
            failed_jobs: failed.to_vec(),
            local_commit: None,
            resume: ResumePart {
                head: if self.is_pushed {
                    self.sha.clone()
                } else {
                    String::new()
                },
                workflow: self.task.workflow.clone(),
                run_id: self.run.as_ref().map(|run| run.id),
                dispatched_at: self.dispatched_at.map(|at| at.to_rfc3339()),
                push_first: self.went_wrong,
                red: self.red_before,
                session: None,
            },
        }
    }

    /// `part` for a wait the loop stopped on `cause`.
    pub fn stopped_part(&self, cause: &StopCause) -> ChecksPart {
        match cause {
            StopCause::ChecksRed { failed, url } => self.part(ChecksResult::Red, Some(url), failed),
            StopCause::ChecksCanceled { url } => self.part(ChecksResult::Canceled, Some(url), &[]),
            _ => {
                let mut part = self.part(ChecksResult::Stopped, None, &[]);
                // Looking again may still find them, but only a new commit can
                // mend a workflow that does not start or lacks the job.
                let lost = matches!(
                    cause,
                    StopCause::RunMissing { .. }
                        | StopCause::RunsAmbiguous { .. }
                        | StopCause::NoChecks { .. }
                );
                part.resume.push_first |= lost || (self.start_failed && self.run.is_none());
                part
            }
        }
    }

    /// The wait for the phase's next `Loop:` task, on the same push.
    pub fn next(&self, task: LoopTask, now: Instant) -> CheckWait {
        CheckWait {
            pushed: self.pushed.clone(),
            entry: self.entry.clone(),
            remote: self.remote.clone(),
            is_pushed: self.is_pushed,
            ..CheckWait::new(
                task,
                self.branch.clone(),
                self.sha.clone(),
                self.minutes,
                now,
            )
        }
    }

    /// Do the next thing that is due, at most one call to the host's tool.
    pub fn step(&mut self, now: Instant, io: &dyn HostIo) -> StepResult {
        if self.stage == Stage::Done {
            return StepResult::Waiting;
        }
        self.last_look = now;
        let late = now >= self.deadline;
        if now < self.next_call && (!late || self.confirming()) {
            return StepResult::Waiting;
        }
        let mut result = if late && !matches!(self.stage, Stage::Find | Stage::Wait) {
            self.out_of_time()
        } else {
            match self.known_entry(io) {
                Err(stopped) => stopped,
                Ok(entry) => match self.stage {
                    Stage::Lookup => self.lookup(now, io, &entry),
                    Stage::Push => self.push(now, io, &entry),
                    Stage::HandStart => self.hand_start(now, io, &entry),
                    Stage::Find => self.find(now, io, &entry),
                    Stage::Wait => self.wait(now, io, &entry),
                    Stage::Done => StepResult::Waiting,
                },
            }
        };
        // Past the limit there is one last look (the computer may have slept
        // through it), with what that look needs at once to be complete.
        if late && result == StepResult::Waiting && self.next_call > now && !self.confirming() {
            result = self.out_of_time();
        }
        if result != StepResult::Waiting {
            self.stage = Stage::Done;
        }
        result
    }

    /// A pull request was green on the last look and only the second is due.
    fn confirming(&self) -> bool {
        self.green_once && self.failure.is_none()
    }

    fn known_entry(&mut self, io: &dyn HostIo) -> Result<HostEntry, StepResult> {
        if self.remote.is_none() {
            let url = io.git_remote_url().unwrap_or_default();
            self.remote = Some(hosts::remote_page(&url).unwrap_or_default());
            if self.entry.is_none() {
                self.entry = hosts::host_for_remote(&url);
            }
        }
        self.entry.clone().ok_or_else(|| {
            self.tool_stop(
                "",
                HostProblem::UnknownHost,
                "the app does not know how to read checks on this remote",
            )
        })
    }

    fn call(&self, io: &dyn HostIo, entry: &HostEntry, args: &[String]) -> ToolRun {
        let run = self
            .run
            .as_ref()
            .map_or(String::new(), |r| r.id.to_string());
        let pr = self.pr.map_or(String::new(), |n| n.to_string());
        let args = hosts::fill(
            args,
            &[
                ("branch", &self.branch),
                ("sha", &self.sha),
                ("file", self.task.workflow.as_deref().unwrap_or("")),
                ("run", &run),
                ("pr", &pr),
                ("remote", self.remote.as_deref().unwrap_or("")),
            ],
        );
        io.host_run(entry, &args)
    }

    fn tool_stop(&self, program: &str, problem: HostProblem, message: &str) -> StepResult {
        let message = message.trim();
        StepResult::Stopped(
            StopCause::HostTool {
                program: program.to_string(),
                problem,
                message: first_line(message),
                pushed: self.is_pushed,
            },
            message.to_string(),
        )
    }

    /// Go on to `stage` on the next look.
    fn to(&mut self, stage: Stage, now: Instant) -> StepResult {
        self.stage = stage;
        self.next_call = now;
        self.looked = false;
        self.answered();
        StepResult::Waiting
    }

    /// Look again after the entry's poll time.
    fn again(&mut self, now: Instant, entry: &HostEntry) -> StepResult {
        self.next_call = now + Duration::from_secs(entry.times.poll_seconds);
        StepResult::Waiting
    }

    fn answered(&mut self) {
        self.retry_since = None;
        self.failure = None;
    }

    /// A call that failed: signed out or not installed stops at once, anything
    /// else is tried again until every call has failed for `retryMinutes`.
    fn failed(
        &mut self,
        now: Instant,
        entry: &HostEntry,
        program: &str,
        kind: ExitKind,
        message: &str,
    ) -> StepResult {
        match kind {
            ExitKind::Missing => return self.tool_stop(program, HostProblem::Missing, message),
            ExitKind::SignedOut => return self.tool_stop(program, HostProblem::SignedOut, message),
            _ => {}
        }
        let since = *self.retry_since.get_or_insert(now);
        if now.duration_since(since) >= minutes(entry.times.retry_minutes) {
            return self.tool_stop(program, HostProblem::Unreachable, message);
        }
        self.failure = Some((program.to_string(), message.to_string()));
        self.again(now, entry)
    }

    fn out_of_time(&self) -> StepResult {
        let no_checks = self.stage == Stage::Wait && self.run.is_none() && self.none_seen;
        // One failed call at the end says little when others were answered,
        // but it leaves open whether something has shown up since.
        let absent = no_checks || self.stage == Stage::Find;
        let failure = self.failure.as_ref().filter(|_| absent || !self.looked);
        if let Some((program, message)) = failure {
            return self.tool_stop(program, HostProblem::Unreachable, message);
        }
        match self.stage {
            Stage::Find => self.never_found(),
            Stage::Wait if no_checks => self.no_checks(),
            _ => StepResult::Stopped(
                StopCause::ChecksTimeout {
                    minutes: self.minutes,
                    url: self.url.clone(),
                },
                String::new(),
            ),
        }
    }

    // ---------------------------------------------- before anything leaves

    fn lookup(&mut self, now: Instant, io: &dyn HostIo, entry: &HostEntry) -> StepResult {
        if is_trunk(&self.branch) {
            let why = format!("the loop never pushes {}", self.branch);
            return StepResult::Stopped(StopCause::PushRefused(why), String::new());
        }
        if self.task.workflow.is_some() {
            return self.to(self.after_lookup(), now);
        }
        if !self.is_pushed {
            match io.git_remote_head(&self.branch) {
                Err(e) => return self.failed(now, entry, "git", ExitKind::Retry, &e),
                Ok(None) => {
                    let branch = self.branch.clone();
                    return StepResult::Stopped(
                        StopCause::NoRemoteBranch { branch },
                        String::new(),
                    );
                }
                Ok(Some(_)) => {}
            }
        }
        let run = self.call(io, entry, &entry.commands.pr_lookup);
        let kind = exit_kind(entry, &run);
        let pushed = self.is_pushed;
        let none = || {
            let said = run.output.trim().to_string();
            StepResult::Stopped(StopCause::NoPullRequest { pushed }, said)
        };
        if kind != ExitKind::Ok {
            if run.output.contains(&entry.says.no_pull_request) {
                return none();
            }
            return self.failed(now, entry, &entry.program, kind, &run.output);
        }
        let answer = json_in(&run.output).unwrap_or_default();
        let (Some(number), Some(state)) = (answer["number"].as_u64(), answer["state"].as_str())
        else {
            return self.tool_stop(&entry.program, HostProblem::Unreadable, &run.output);
        };
        if !state.eq_ignore_ascii_case("open") {
            return none();
        }
        self.pr = Some(number);
        self.url = answer["url"].as_str().unwrap_or("").to_string();
        self.to(self.after_lookup(), now)
    }

    fn after_lookup(&self) -> Stage {
        if self.is_pushed {
            self.after_push()
        } else {
            Stage::Push
        }
    }

    fn after_push(&self) -> Stage {
        if self.task.workflow.is_some() {
            Stage::HandStart
        } else {
            Stage::Wait
        }
    }

    fn push(&mut self, now: Instant, io: &dyn HostIo, entry: &HostEntry) -> StepResult {
        match io.git_unpushed(&self.branch) {
            Err(e) => return self.failed(now, entry, "git", ExitKind::Retry, &e),
            Ok(commits) => {
                // The push sends HEAD, so its checks are the ones that count.
                if let Some(head) = commits.first() {
                    self.sha.clone_from(head);
                    self.pushed = commits;
                }
            }
        }
        let run = io.git_push(&self.branch);
        if run.ok {
            self.is_pushed = true;
            return self.to(self.after_push(), now);
        }
        // git (or its hook) said no, against a push that never got through.
        let rejected = run
            .output
            .lines()
            .map(str::trim)
            .find(|line| line.contains("rejected") || line.contains("non-fast-forward"));
        let refused = run.output.starts_with(loop_tools::PUSH_REFUSED)
            || run.output.contains("failed to push some refs");
        if rejected.is_some() || refused {
            let line = rejected.map_or_else(|| first_line(&run.output), first_line);
            return StepResult::Stopped(
                StopCause::PushRefused(line),
                run.output.trim().to_string(),
            );
        }
        self.failed(now, entry, "git", ExitKind::Retry, &run.output)
    }

    // ------------------------------------------------------- the hand start

    fn hand_start(&mut self, now: Instant, io: &dyn HostIo, entry: &HostEntry) -> StepResult {
        self.dispatched_at = Some(Utc::now());
        let run = self.call(io, entry, &entry.commands.hand_start);
        let kind = exit_kind(entry, &run);
        if matches!(kind, ExitKind::Missing | ExitKind::SignedOut) {
            // Nothing was asked of the host, so Continue may start it yet.
            self.dispatched_at = None;
            return self.failed(now, entry, &entry.program, kind, &run.output);
        }
        self.start_failed = kind != ExitKind::Ok;
        self.printed = run.output;
        match printed_run(&self.printed) {
            Some(run) => self.found(run, now),
            None => self.to(Stage::Find, now),
        }
    }

    fn found(&mut self, run: RunRef, now: Instant) -> StepResult {
        self.url.clone_from(&run.url);
        self.run = Some(run);
        self.to(Stage::Wait, now)
    }

    fn find(&mut self, now: Instant, io: &dyn HostIo, entry: &HostEntry) -> StepResult {
        let until = *self
            .find_until
            .get_or_insert(now + minutes(entry.times.find_minutes));
        let run = self.call(io, entry, &entry.commands.run_list);
        let kind = exit_kind(entry, &run);
        if kind != ExitKind::Ok {
            return self.failed(now, entry, &entry.program, kind, &run.output);
        }
        self.answered();
        self.looked = true;
        let after = self.dispatched_at.unwrap_or_else(Utc::now);
        match match_runs(&self.printed, &run.output, &self.branch, &self.sha, after) {
            RunMatch::One(run) => self.found(run, now),
            RunMatch::Many(runs) => StepResult::Stopped(
                StopCause::RunsAmbiguous {
                    urls: runs.into_iter().map(|run| run.url).collect(),
                },
                String::new(),
            ),
            RunMatch::Unreadable(text) => {
                self.tool_stop(&entry.program, HostProblem::Unreadable, &text)
            }
            RunMatch::None if now >= until => self.never_found(),
            RunMatch::None => self.again(now, entry),
        }
    }

    /// No run to be found. When the hand start itself had failed, what it said
    /// is the reason.
    fn never_found(&self) -> StepResult {
        if self.start_failed {
            let program = self.entry.as_ref().map_or("", |entry| &entry.program);
            return self.tool_stop(program, HostProblem::Unreachable, &self.printed);
        }
        let remote = self.remote.as_deref().filter(|remote| !remote.is_empty());
        let page = match (&self.entry, remote) {
            (Some(entry), Some(remote)) => {
                let file = self.task.workflow.as_deref().unwrap_or("");
                hosts::fill_text(&entry.runs_page, &[("remote", remote), ("file", file)])
            }
            _ => String::new(),
        };
        StepResult::Stopped(StopCause::RunMissing { page }, String::new())
    }

    fn no_checks(&self) -> StepResult {
        StepResult::Stopped(
            StopCause::NoChecks {
                pr: self.pr.filter(|_| self.run.is_none()),
                missing: self.missing.clone(),
                url: self.url.clone(),
            },
            String::new(),
        )
    }

    /// What the host shows belongs to another commit than the one pushed.
    fn other_commit(&self, entry: &HostEntry, what: &str, commit: &str) -> StepResult {
        let short = |sha: &str| -> String { sha.chars().take(7).collect() };
        StepResult::Stopped(
            StopCause::HostTool {
                program: entry.program.clone(),
                problem: HostProblem::OtherCommit,
                message: format!(
                    "{what} is on commit {}, not {}",
                    short(commit),
                    short(&self.sha)
                ),
                pushed: self.is_pushed,
            },
            String::new(),
        )
    }

    // -------------------------------------------------------------- the wait

    fn wait(&mut self, now: Instant, io: &dyn HostIo, entry: &HostEntry) -> StepResult {
        let find = minutes(entry.times.find_minutes);
        let until = *self.find_until.get_or_insert(now + find);
        let checks = if self.run.is_some() {
            self.run_checks(now, io, entry)
        } else {
            self.pr_checks(now, until, io, entry)
        };
        let checks = match checks {
            Ok(checks) => checks,
            Err(result) => return result,
        };
        self.answered();
        self.looked = true;
        let read = read_checks(&checks, &self.task.jobs);
        self.none_seen = read == ChecksRead::Empty;
        self.missing = if checks.is_empty() && self.run.is_none() {
            // Nothing at all: no job in particular is the one missing.
            Vec::new()
        } else {
            let gone = |job: &&String| !has_job(&checks, std::slice::from_ref(*job));
            self.task.jobs.iter().filter(gone).cloned().collect()
        };
        let green_before = std::mem::replace(
            &mut self.green_once,
            matches!(read, ChecksRead::Green { .. }),
        );
        match read {
            // A pull request lists a job only once the ones it needs are done:
            // for a moment all that is listed can be green. So look twice, and
            // before the second look see that its head is still the same commit.
            ChecksRead::Green { .. } if self.run.is_none() && !green_before => {
                self.head_seen = false;
                self.again(now, entry)
            }
            ChecksRead::Green { counted, seen } => {
                let source = match (&self.task.workflow, self.pr) {
                    (Some(file), _) => Source::HandStart(file.clone()),
                    (None, pr) => Source::PullRequest(pr.unwrap_or(0)),
                };
                StepResult::Green(GreenRun {
                    run_url: address_of(&checks, &counted).unwrap_or_else(|| self.url.clone()),
                    source,
                    counted,
                    seen,
                    pushed: self.pushed.clone(),
                })
            }
            ChecksRead::Red { failed } => {
                let url = address_of(&checks, &failed).unwrap_or_else(|| self.url.clone());
                StepResult::Stopped(StopCause::ChecksRed { failed, url }, String::new())
            }
            ChecksRead::Canceled => {
                let gone: Vec<String> = checks
                    .iter()
                    .filter(|c| c.bucket == "cancel" && counts(&c.name, &self.task.jobs))
                    .map(|c| c.name.clone())
                    .collect();
                let url = address_of(&checks, &gone).unwrap_or_else(|| self.url.clone());
                StepResult::Stopped(StopCause::ChecksCanceled { url }, String::new())
            }
            ChecksRead::Pending => {
                // A rerun, or new checks: a red after this is a new one.
                self.red_before = false;
                self.went_wrong = false;
                // Something runs: what it leads to gets its own time to appear.
                self.find_until = Some(now + find);
                self.again(now, entry)
            }
            ChecksRead::Empty if self.run_ended => self.no_checks(),
            ChecksRead::Empty if self.run.is_none() && now >= until => self.no_checks(),
            ChecksRead::Empty => self.again(now, entry),
        }
    }

    /// The jobs of the run that was started by hand. While the run goes on, a
    /// green that names no jobs is not one yet: more jobs may follow.
    fn run_checks(
        &mut self,
        now: Instant,
        io: &dyn HostIo,
        entry: &HostEntry,
    ) -> Result<Vec<Check>, StepResult> {
        let run = self.call(io, entry, &entry.commands.run_view);
        let kind = exit_kind(entry, &run);
        if kind != ExitKind::Ok {
            return Err(self.failed(now, entry, &entry.program, kind, &run.output));
        }
        let mut checks = checks_from_run(&run.output)
            .map_err(|text| self.tool_stop(&entry.program, HostProblem::Unreadable, &text))?;
        let answer = json_in(&run.output).unwrap_or_default();
        if let Some(other) = answer["headSha"].as_str().filter(|sha| *sha != self.sha) {
            return Err(self.other_commit(entry, "the started run", other));
        }
        let ended = answer["status"].as_str() == Some("completed");
        self.run_ended = ended;
        let result = answer["conclusion"].as_str().unwrap_or("");
        let extra = |name: String, bucket: &str| Check {
            name,
            bucket: bucket.to_string(),
            link: self.url.clone(),
        };
        if !ended && self.task.jobs.is_empty() {
            checks.push(extra("the run".to_string(), "pending"));
        } else if ended && result != "success" {
            // The run went wrong before a job that counts, or before any. A
            // run that succeeded without one failed nowhere: that is `Empty`.
            let bucket = if result == "cancelled" {
                "cancel"
            } else {
                "fail"
            };
            if checks.is_empty() && self.task.jobs.is_empty() {
                checks.push(extra(format!("the run ({result})"), bucket));
            }
            for job in &self.task.jobs {
                if !has_job(&checks, std::slice::from_ref(job)) {
                    checks.push(extra(format!("{job} (not in the run)"), bucket));
                }
            }
        }
        Ok(checks)
    }

    fn pr_checks(
        &mut self,
        now: Instant,
        until: Instant,
        io: &dyn HostIo,
        entry: &HostEntry,
    ) -> Result<Vec<Check>, StepResult> {
        if !self.head_seen {
            // Right after a push the pull request can still show the commit
            // before it, whose checks may all be green.
            let run = self.call(io, entry, &entry.commands.pr_lookup);
            let kind = exit_kind(entry, &run);
            if kind != ExitKind::Ok {
                return Err(self.failed(now, entry, &entry.program, kind, &run.output));
            }
            self.answered();
            let answer = json_in(&run.output).unwrap_or_default();
            let head = answer["headRefOid"].as_str().unwrap_or(&self.sha);
            if head == self.sha {
                self.head_seen = true;
                self.next_call = now;
                return Err(StepResult::Waiting);
            }
            if self.green_once {
                // It showed the pushed commit before, so it has moved on.
                let what = format!("pull request #{}", self.pr.unwrap_or(0));
                return Err(self.other_commit(entry, &what, head));
            }
            if now >= until {
                return Err(self.no_checks());
            }
            return Err(self.again(now, entry));
        }
        let run = self.call(io, entry, &entry.commands.pr_checks);
        // A red or a pending check may change the exit code: the list decides.
        if let Ok(checks) = checks_from_pr(&run.output) {
            return Ok(checks);
        }
        match exit_kind(entry, &run) {
            ExitKind::Ok => {
                Err(self.tool_stop(&entry.program, HostProblem::Unreadable, &run.output))
            }
            ExitKind::Retry if run.output.contains(&entry.says.no_checks) => Ok(Vec::new()),
            // No list to read, but the exit code says that something runs.
            ExitKind::Pending => Ok(vec![Check {
                name: "the checks".to_string(),
                bucket: "pending".to_string(),
                link: String::new(),
            }]),
            kind => Err(self.failed(now, entry, &entry.program, kind, &run.output)),
        }
    }
}

// --------------------------------------------------------- the green write

/// Where a green is written.
pub struct GreenWrite<'a> {
    pub project: &'a Path,
    pub spec: &'a str,
    pub phase: u32,
    pub phase_file: PathBuf,
    /// The line that marks the phase approved.
    pub approval: &'a str,
    /// How long the spec's commit may run, hooks included.
    pub limit: Duration,
}

/// What a green left to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Written {
    /// The phase has another `Loop:` task, so it is not done yet.
    More(LoopTask),
    /// The phase is marked done; the commit of its spec files, when git keeps
    /// them. It is never pushed by itself.
    Done { local_commit: Option<String> },
}

/// Note the green in the phase file and tick its task. With no other `Loop:`
/// task open, also mark the phase done and commit the phase file and
/// `overview.md`, nothing else. A failure puts both files back as they were.
pub fn write_green(at: &GreenWrite, task_id: &str, line: &str) -> Result<Written, String> {
    let file = at.phase_file.as_path();
    let read = || std::fs::read_to_string(file).map_err(|e| format!("it could not be read ({e})"));
    let before = read()?;
    let text = with_note(&with_tick(&before, task_id)?, line);
    let next = loop_line::open_loop_tasks(&text)?.into_iter().next();
    let message = loop_tools::commit_message(
        at.project,
        &format!("Mark phase {} done after its checks went green", at.phase),
    )?;
    write_atomic(file, &text)?;
    if let Some(task) = next {
        return Ok(Written::More(task));
    }
    // Only over what was written here: an edit made in between is the person's.
    let put_back = |why: String| match read() {
        Ok(now) if now == text => match write_atomic(file, &before) {
            Ok(()) => why,
            Err(e) => format!("{why}; the phase file could not be put back ({e})"),
        },
        _ => format!("{why}; the phase file changed meanwhile, so it was left as it is"),
    };
    let prepared = Prepared {
        message,
        phase_file: at.phase_file.clone(),
    };
    let marked = loop_commit::mark(&prepared, at.project, at.spec, at.phase, at.approval)
        .map_err(|failure| put_back(first_line(&failure.message)))?;
    commit_spec(at, &prepared, &marked.overview)
        .map(|local_commit| Written::Done { local_commit })
        .map_err(|why| match loop_commit::undo(&prepared, &marked) {
            Ok(()) => put_back(why),
            Err(e) => format!("{why}; the phase is still marked done ({e})"),
        })
}

/// Commit the two spec files alone. `None` when git keeps neither of them.
fn commit_spec(
    at: &GreenWrite,
    prepared: &Prepared,
    overview: &Path,
) -> Result<Option<String>, String> {
    let both = [prepared.phase_file.as_path(), overview];
    let added = loop_tools::git_add_paths(at.project, &both);
    if !added.ok {
        return Err(format!("git add failed: {}", first_line(&added.output)));
    }
    let staged: Vec<&Path> = both
        .into_iter()
        .filter(|path| loop_tools::git_has_staged(at.project, path))
        .collect();
    if staged.is_empty() {
        return Ok(None);
    }
    let done = loop_tools::git_commit_only(at.project, &prepared.message, &staged, at.limit);
    if !done.ok {
        loop_tools::git_unstage_paths(at.project, &staged);
        return Err(format!(
            "git refused the commit: {}",
            first_line(&done.output)
        ));
    }
    Ok(loop_tools::git_head_short(at.project))
}

/// Whether each line of `text` is outside a fenced code block, with the line.
fn unfenced(text: &str) -> impl Iterator<Item = (bool, &str)> {
    let mut fenced = false;
    text.split_inclusive('\n').map(move |line| {
        let start = line.trim_start();
        let fence = start.starts_with("```") || start.starts_with("~~~");
        if fence {
            fenced = !fenced;
        }
        (!fenced && !fence, line)
    })
}

/// `text` with task `id`'s open checkbox ticked.
fn with_tick(text: &str, id: &str) -> Result<String, String> {
    let open = format!("- [ ] **Task {id}:");
    let mut found = false;
    let out = unfenced(text)
        .map(|(plain, line)| {
            if plain && !found && line.starts_with(&open) {
                found = true;
                line.replacen("- [ ]", "- [x]", 1)
            } else {
                line.to_string()
            }
        })
        .collect();
    if found {
        Ok(out)
    } else {
        Err(format!("Task {id} is not open in the phase file any more"))
    }
}

/// `text` with `line` at the end of its Notes, which are made before the
/// completion summary (or at the end) when the file has none. The file's own
/// line endings are kept.
fn with_note(text: &str, line: &str) -> String {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<(bool, &str)> = unfenced(text)
        .map(|(plain, line)| (plain, line.trim_end_matches(['\r', '\n'])))
        .collect();
    let heading = |name: &str| {
        lines
            .iter()
            .position(|(plain, l)| *plain && l.trim_end().eq_ignore_ascii_case(name))
    };
    let mut out: Vec<&str> = lines.iter().map(|(_, l)| *l).collect();
    if let Some(at) = heading("## Notes") {
        let end = lines[at + 1..]
            .iter()
            .position(|(plain, l)| *plain && (l.starts_with("## ") || l.starts_with("# ")))
            .map_or(lines.len(), |n| at + 1 + n);
        let last = (at..end)
            .rev()
            .find(|i| !out[*i].trim().is_empty())
            .unwrap_or(at);
        // Straight under another bullet; anything else gets a blank line.
        let mut new = vec![line];
        if last == at || !out[last].trim_start().starts_with("- ") {
            new.insert(0, "");
        }
        if last + 1 == end && end < out.len() {
            new.push("");
        }
        out.splice(last + 1..last + 1, new);
    } else if let Some(at) = heading("## Phase Completion Summary") {
        out.splice(at..at, ["## Notes", "", line, ""]);
    } else {
        if out.last().is_some_and(|l| !l.trim().is_empty()) {
            out.push("");
        }
        out.extend(["## Notes", "", line]);
    }
    let mut joined = out.join(eol);
    joined.push_str(eol);
    joined
}

// --------------------------------------------------------------- the words

/// "built and pushed" once the push went through, else "built".
fn how_far(pushed: bool) -> &'static str {
    if pushed {
        "built and pushed"
    } else {
        "built"
    }
}

/// The stop screen's heading for a stop of this module's; empty for any other.
pub fn reason(cause: &StopCause, phase: u32) -> String {
    let (pushed, why) = match cause {
        StopCause::ChecksRed { .. } => (true, "a check failed on GitHub".to_string()),
        StopCause::ChecksCanceled { .. } => {
            (true, "its check run was canceled on GitHub".to_string())
        }
        StopCause::ChecksTimeout { minutes, .. } => (
            true,
            format!("its checks were still running after {minutes} minutes"),
        ),
        StopCause::HostTool {
            program,
            problem,
            pushed,
            ..
        } => (
            *pushed,
            match problem {
                HostProblem::SignedOut => format!("{program} is signed out"),
                HostProblem::Missing => format!("{program} is not installed"),
                HostProblem::Unreachable => format!("{program} kept failing"),
                HostProblem::UnknownHost => {
                    "the app does not know how to read checks on this remote".to_string()
                }
                HostProblem::Unreadable => {
                    format!("{program} gave an answer the app could not read")
                }
                HostProblem::OtherCommit => "its checks belong to another commit".to_string(),
            },
        ),
        StopCause::RunMissing { .. } => (true, "the started run never showed up".to_string()),
        StopCause::RunsAmbiguous { .. } => (
            true,
            "more than one run matches the one it started".to_string(),
        ),
        StopCause::NoChecks { missing, .. } if !missing.is_empty() => {
            (true, format!("no check was found for {}", some_of(missing)))
        }
        StopCause::NoChecks { .. } => (true, "no checks started for this commit".to_string()),
        StopCause::PushRefused(_) => (false, "its push was refused".to_string()),
        StopCause::NoPullRequest { pushed } => {
            (*pushed, "its branch has no open pull request".to_string())
        }
        StopCause::NoRemoteBranch { .. } => {
            (false, "its branch is not on the remote yet".to_string())
        }
        _ => return String::new(),
    };
    format!("Phase {phase} is {}, but {why}.", how_far(pushed))
}

/// The heading for a red that Continue building met again.
pub fn still_red_reason(phase: u32) -> String {
    format!("Phase {phase} is built and pushed, and its check is still red on GitHub.")
}

/// What to do about it when there were uncommitted changes, which no push takes.
pub const STILL_RED_UNCOMMITTED: &str = "You have uncommitted changes, and those are not pushed. If your fix is among them, commit it, then press Continue building. If it was a flake, rerun the failed jobs on GitHub first.";

/// The detail line when the person stopped the loop during the wait.
pub fn stopped_line(phase: u32, wait: &CheckWait) -> String {
    let head = format!("Stopped while waiting on Phase {phase}'s checks");
    if !wait.is_pushed {
        return format!("{head}: committed, but not pushed yet");
    }
    let at = if wait.url.is_empty() {
        String::new()
    } else {
        format!(": {}", wait.url)
    };
    format!("{head}. Whatever runs on GitHub was left running{at}")
}

/// "app (ubuntu-latest), web and 2 more".
fn some_of(names: &[String]) -> String {
    let short = |name: &String| -> String { name.chars().take(40).collect() };
    let shown: Vec<String> = names.iter().take(2).map(short).collect();
    match names.len().saturating_sub(2) {
        0 => shown.join(" and "),
        more => format!("{} and {more} more", shown.join(", ")),
    }
}

/// The detail line under the heading; empty for any other cause.
pub fn line(cause: &StopCause, phase: u32) -> String {
    let at = |url: &str| {
        if url.is_empty() {
            String::new()
        } else {
            format!(": {url}")
        }
    };
    match cause {
        StopCause::ChecksRed { failed, url } => {
            format!("Phase {phase}'s checks failed in {}{}", some_of(failed), at(url))
        }
        StopCause::ChecksCanceled { url } => {
            format!("Phase {phase}'s check run was canceled{}", at(url))
        }
        StopCause::ChecksTimeout { minutes, url } => format!(
            "Phase {phase}'s checks did not finish in {minutes} minutes{}",
            at(url)
        ),
        StopCause::HostTool {
            problem: HostProblem::OtherCommit,
            message,
            ..
        } => format!("Phase {phase}'s checks were not counted: {message}"),
        StopCause::HostTool {
            program, message, ..
        } => {
            let who = if program.is_empty() { "the app" } else { program };
            let what = if message.is_empty() {
                "it gave no reason"
            } else {
                message
            };
            format!("Phase {phase}'s checks could not be read. From {who}: {what}")
        }
        StopCause::RunMissing { page } => format!(
            "The workflow was started for Phase {phase}, but no run of it was found{}",
            at(page)
        ),
        StopCause::RunsAmbiguous { urls } => format!(
            "{} runs could be the one started for Phase {phase}; the loop does not guess",
            urls.len()
        ),
        StopCause::NoChecks { pr, missing, .. } => {
            let what = if missing.is_empty() {
                "no checks".to_string()
            } else {
                format!("no check for {}", some_of(missing))
            };
            let on = pr.map_or("The started run".to_string(), |pr| {
                format!("Pull request #{pr}")
            });
            format!("{on} shows {what} on Phase {phase}'s commit")
        }
        StopCause::PushRefused(why) => format!("Phase {phase} was not pushed: {why}"),
        StopCause::NoPullRequest { pushed: true } => format!(
            "Phase {phase} is pushed, but with no open pull request and no workflow named, its next Loop: task has no checks to wait for"
        ),
        StopCause::NoPullRequest { .. } => format!(
            "Phase {phase} was not pushed: with no open pull request and no workflow named, no checks would run"
        ),
        StopCause::NoRemoteBranch { branch } => format!(
            "Phase {phase} was not pushed: {branch} is not on origin yet, and the task names no workflow"
        ),
        _ => String::new(),
    }
}

/// What to do next, in one line of at most 300 characters; empty for any
/// other cause.
pub fn advice(cause: &StopCause) -> String {
    match cause {
        StopCause::ChecksRed { .. } => "Look at the failed jobs. Rerun them on GitHub if it was a flake; otherwise fix the problem, with an agent or by hand. Then press Continue building.".to_string(),
        StopCause::ChecksCanceled { .. } => "Find out why the run was canceled and rerun it on GitHub, or fix what was wrong, with an agent or by hand. Then press Continue building.".to_string(),
        StopCause::ChecksTimeout { .. } => "Press Continue building to go back to the wait. If your checks often take this long, raise the wait limit in the loop setup.".to_string(),
        StopCause::HostTool { program, problem, .. } => match problem {
            HostProblem::SignedOut => {
                let step = hosts::sign_in_step_for(program);
                let mut chars = step.chars();
                let first = chars.next().map(|c| c.to_ascii_uppercase()).unwrap_or_default();
                format!("{first}{}, then press Continue building.", chars.as_str())
            }
            HostProblem::Missing => format!("Install {program} and make sure it is on your PATH, then press Continue building."),
            HostProblem::Unreachable => format!("Read what {program} said below. Check your connection, then press Continue building."),
            HostProblem::UnknownHost => "Push this branch and check it by hand, then tick the task. The app reads checks only for remotes on github.com.".to_string(),
            HostProblem::Unreadable => format!("Read what {program} said below. An update of {program} may help. Then press Continue building."),
            HostProblem::OtherCommit => "Someone may have pushed to this branch or updated it on GitHub. Bring their commits in yourself: the loop never forces a push. Then press Continue building.".to_string(),
        },
        StopCause::RunMissing { .. } => "Look at the workflow's runs on GitHub. When the run is there, press Continue building. The loop never starts it a second time in one wait.".to_string(),
        StopCause::RunsAmbiguous { .. } => "Look at the runs listed below. Cancel the ones you do not need, or wait for them, then press Continue building.".to_string(),
        StopCause::NoChecks { missing, .. } if !missing.is_empty() => "Check that the names after jobs: on the task's Loop: line match the workflow's jobs, and that those jobs run for this branch. Then press Continue building.".to_string(),
        StopCause::NoChecks { .. } => "Check that a workflow runs on this pull request, and that the names after jobs: on the task's Loop: line match its jobs. Then press Continue building.".to_string(),
        StopCause::PushRefused(_) => "Read what git said below. If someone else moved the branch, bring their commits in yourself: the loop never forces a push. Then press Continue building.".to_string(),
        StopCause::NoPullRequest { .. } => "Open a pull request for this branch, or name a workflow on the task's Loop: line (start app.yml). Then press Continue building.".to_string(),
        StopCause::NoRemoteBranch { .. } => "Push the branch and open a pull request, or name a workflow on the task's Loop: line (start app.yml). Then press Continue building.".to_string(),
        _ => String::new(),
    }
}

/// The evidence under a stop of this module's: addresses, jobs and what the
/// tool printed. Empty for any other cause.
pub fn evidence(cause: &StopCause, output: Option<&str>) -> String {
    let list = |title: &str, items: &[String]| -> String {
        let items: String = items.iter().map(|item| format!("- {item}\n")).collect();
        format!("\n## {title}\n\n{items}")
    };
    let page = |url: &String| {
        if url.is_empty() {
            String::new()
        } else {
            list("Where to look", std::slice::from_ref(url))
        }
    };
    let mut md = match cause {
        StopCause::ChecksRed { failed, url } => {
            format!("{}{}", list("Failed jobs", failed), page(url))
        }
        StopCause::ChecksCanceled { url } | StopCause::ChecksTimeout { url, .. } => page(url),
        StopCause::RunMissing { page: url } => page(url),
        StopCause::RunsAmbiguous { urls } => list("The runs that match", urls),
        StopCause::NoChecks { missing, url, .. } if !missing.is_empty() => {
            format!("{}{}", list("Jobs not found", missing), page(url))
        }
        StopCause::NoChecks { url, .. } => page(url),
        StopCause::HostTool { .. }
        | StopCause::PushRefused(_)
        | StopCause::NoPullRequest { .. }
        | StopCause::NoRemoteBranch { .. } => String::new(),
        _ => return String::new(),
    };
    if let Some(output) = output.filter(|text| !text.is_empty()) {
        md.push_str(&format!(
            "\n## What the tool said\n\n{}",
            crate::loop_driver::fenced(output)
        ));
    }
    md.push_str("\nThe phase's commit is made and its Loop: task is still open. Nothing was rerun, canceled or forced.\n");
    md
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;

    fn github() -> HostEntry {
        hosts::host_for_remote("https://github.com/acme/lunch").expect("the GitHub entry")
    }

    fn ran(code: i32, output: &str) -> ToolRun {
        ToolRun {
            ok: code == 0,
            code: Some(code),
            output: output.to_string(),
        }
    }

    fn strings(all: &[&str]) -> Vec<String> {
        all.iter().map(|s| s.to_string()).collect()
    }

    fn check(name: &str, bucket: &str) -> Check {
        Check {
            name: name.into(),
            bucket: bucket.into(),
            link: String::new(),
        }
    }

    #[test]
    fn each_exit_code_has_its_meaning() {
        let entry = github();
        for (code, kind) in [
            (0, ExitKind::Ok),
            (1, ExitKind::Retry),
            (2, ExitKind::Canceled),
            (4, ExitKind::SignedOut),
            (8, ExitKind::Pending),
            (99, ExitKind::Retry),
        ] {
            assert_eq!(exit_kind(&entry, &ran(code, "")), kind, "{code}");
        }
        let none = |output: &str| ToolRun {
            ok: false,
            code: None,
            output: output.into(),
        };
        let gone = format!("gh {}", loop_tools::NOT_INSTALLED);
        assert_eq!(exit_kind(&entry, &none(&gone)), ExitKind::Missing);
        // Cut off at its time limit: worth another try.
        assert_eq!(
            exit_kind(&entry, &none("(stopped after 1 minute)")),
            ExitKind::Retry
        );
    }

    fn listed(id: u64, sha: &str, at: &str) -> Value {
        serde_json::json!({
            "databaseId": id, "url": format!("https://github.com/a/b/actions/runs/{id}"),
            "headBranch": "feature/x", "headSha": sha, "event": "workflow_dispatch",
            "createdAt": at, "status": "queued", "conclusion": "",
        })
    }

    #[test]
    fn the_started_run_is_the_printed_one_or_the_only_one_that_fits() {
        let after: DateTime<Utc> = "2026-12-18T11:00:00.900Z".parse().unwrap();
        let find = |printed: &str, runs: &[Value]| {
            let list = Value::Array(runs.to_vec()).to_string();
            match_runs(printed, &list, "feature/x", "abc", after)
        };
        let run = |id: u64| RunRef {
            id,
            url: format!("https://github.com/a/b/actions/runs/{id}"),
        };
        let (one, two) = (
            listed(1, "abc", "2026-12-18T11:00:00Z"),
            listed(2, "abc", "2026-12-18T11:00:05Z"),
        );
        let printed = "Created run\nhttps://github.com/a/b/actions/runs/9\n";
        assert_eq!(
            find(printed, &[one.clone(), two.clone()]),
            RunMatch::One(run(9))
        );
        assert_eq!(find("", std::slice::from_ref(&one)), RunMatch::One(run(1)));
        assert_eq!(
            find("", &[one.clone(), two]),
            RunMatch::Many(vec![run(1), run(2)])
        );
        assert_eq!(
            find("", &[listed(3, "other", "2026-12-18T11:00:05Z")]),
            RunMatch::None
        );
        assert_eq!(
            find("", &[listed(4, "abc", "2026-12-18T10:59:59Z")]),
            RunMatch::None
        );
        assert_eq!(
            match_runs("", "<html>", "feature/x", "abc", after),
            RunMatch::Unreadable("<html>".into())
        );
        // A hint beside the answer is not part of it.
        let noisy = format!("hint: try gh\n  - later\n{}\n", Value::Array(vec![one]));
        assert_eq!(
            match_runs("", &noisy, "feature/x", "abc", after),
            RunMatch::One(run(1))
        );
    }

    #[test]
    fn checks_read_as_green_red_canceled_pending_or_empty() {
        let none: Vec<String> = Vec::new();
        let app = strings(&["app"]);
        let read = |checks: &[(&str, &str)], jobs: &[String]| {
            let checks: Vec<Check> = checks.iter().map(|(n, b)| check(n, b)).collect();
            read_checks(&checks, jobs)
        };
        assert_eq!(
            read(&[("app", "pass"), ("lint", "skipping")], &none),
            ChecksRead::Green {
                counted: strings(&["app"]),
                seen: vec![]
            }
        );
        assert_eq!(
            read(&[("lint", "skipping")], &none),
            ChecksRead::Green {
                counted: strings(&["lint"]),
                seen: vec![]
            }
        );
        assert_eq!(
            read(&[("a", "cancel"), ("b", "fail"), ("c", "pending")], &none),
            ChecksRead::Red {
                failed: strings(&["b"])
            }
        );
        assert_eq!(
            read(&[("a", "cancel"), ("c", "pending")], &none),
            ChecksRead::Canceled
        );
        assert_eq!(
            read(&[("a", "pass"), ("c", "pending")], &none),
            ChecksRead::Pending
        );
        assert_eq!(read(&[], &none), ChecksRead::Empty);
        // Only `app` and its matrix count; the others are seen.
        assert_eq!(
            read(
                &[
                    ("app (windows-latest)", "pass"),
                    ("app (ubuntu-latest)", "pass"),
                    ("apple", "fail"),
                    ("lint", "pass"),
                ],
                &app
            ),
            ChecksRead::Green {
                counted: strings(&["app (windows-latest)", "app (ubuntu-latest)"]),
                seen: vec![
                    ("apple".into(), "fail".into()),
                    ("lint".into(), "pass".into())
                ],
            }
        );
        // The named job can still come while something runs, not after.
        assert_eq!(read(&[("changes", "pending")], &app), ChecksRead::Pending);
        assert_eq!(read(&[("changes", "pass")], &app), ChecksRead::Empty);
    }

    #[test]
    fn both_answers_read_into_checks() {
        let link = "https://github.com/a/b/actions/runs/7/job/8";
        let pr = format!(r#"[{{"name":"app","bucket":"pass","link":"{link}","state":"SUCCESS"}}]"#);
        let checks = checks_from_pr(&pr).unwrap();
        assert_eq!(
            (checks[0].name.as_str(), checks[0].bucket.as_str()),
            ("app", "pass")
        );
        assert_eq!(
            run_url_from_link(&checks[0].link),
            "https://github.com/a/b/actions/runs/7"
        );
        assert_eq!(
            run_url_from_link("https://ci.example/7"),
            "https://ci.example/7"
        );
        assert!(checks_from_pr("oops").is_err());
        assert!(checks_from_pr(r#"[{"name":"app"}]"#).is_err());

        let run = r#"{"url":"u","status":"in_progress","jobs":[
            {"name":"a","conclusion":"success"},{"name":"b","conclusion":null},
            {"name":"c","conclusion":""},{"name":"d","conclusion":"skipped"},
            {"name":"e","conclusion":"cancelled"},{"name":"f","conclusion":"timed_out"}]}"#;
        let buckets: Vec<String> = checks_from_run(run)
            .unwrap()
            .into_iter()
            .map(|c| c.bucket)
            .collect();
        assert_eq!(
            buckets,
            ["pass", "pending", "pending", "skipping", "cancel", "fail"]
        );
        assert!(checks_from_run("oops").is_err());
        assert!(checks_from_run("{}").is_err());
    }

    #[test]
    fn the_notes_line_reads_word_for_word() {
        let url = "https://github.com/a/b/actions/runs/7";
        let counted = strings(&[
            "app (ubuntu-latest)",
            "app (windows-latest)",
            "app (macos-latest)",
        ]);
        let say =
            |source: &Source, counted: &[String], jobs: &[String], seen: &[(String, String)]| {
                notes_line(
                    "2026-12-18",
                    url,
                    source,
                    "feature/x",
                    "abc1234",
                    counted,
                    jobs,
                    seen,
                )
            };
        assert_eq!(
            say(&Source::PullRequest(34), &counted, &strings(&["app"]), &[]),
            format!("- Checks green 2026-12-18: {url} · PR #34 · feature/x @ abc1234 · ubuntu, windows, macos green (app)")
        );
        let seen = [
            ("npm test".to_string(), "fail".to_string()),
            ("lint".to_string(), "pass".to_string()),
            ("docs".to_string(), "pending".to_string()),
        ];
        assert_eq!(
            say(&Source::HandStart("app.yml".into()), &strings(&["app"]), &strings(&["app"]), &seen),
            format!("- Checks green 2026-12-18: {url} · hand start app.yml · feature/x @ abc1234 · app green (app) · also seen: npm test red · also seen: docs pending")
        );
        assert_eq!(
            say(
                &Source::PullRequest(1),
                &strings(&["lint", "web"]),
                &[],
                &[]
            ),
            format!(
                "- Checks green 2026-12-18: {url} · PR #1 · feature/x @ abc1234 · lint, web green"
            )
        );
    }

    // ---------------------------------------------- the stages, on a test clock

    /// Answers each call from a list and keeps what was asked.
    struct FakeIo {
        remote: Option<&'static str>,
        head: RefCell<Result<Option<String>, String>>,
        push: RefCell<VecDeque<ToolRun>>,
        answers: RefCell<VecDeque<ToolRun>>,
        asked: RefCell<Vec<String>>,
        pushes: Cell<u32>,
    }

    impl FakeIo {
        fn new(answers: &[ToolRun]) -> FakeIo {
            FakeIo {
                remote: Some("git@github.com:a/b.git"),
                head: RefCell::new(Ok(Some("old".into()))),
                push: RefCell::new(VecDeque::new()),
                answers: RefCell::new(answers.iter().cloned().collect()),
                asked: RefCell::new(Vec::new()),
                pushes: Cell::new(0),
            }
        }
    }

    impl HostIo for FakeIo {
        fn git_remote_url(&self) -> Option<String> {
            self.remote.map(String::from)
        }
        fn git_remote_head(&self, _: &str) -> Result<Option<String>, String> {
            self.head.borrow().clone()
        }
        fn git_unpushed(&self, _: &str) -> Result<Vec<String>, String> {
            Ok(vec!["abc1234def".into()])
        }
        fn git_push(&self, _: &str) -> ToolRun {
            self.pushes.set(self.pushes.get() + 1);
            self.push.borrow_mut().pop_front().unwrap_or(ran(0, ""))
        }
        /// The last answer stands for every call after it.
        fn host_run(&self, _: &HostEntry, args: &[String]) -> ToolRun {
            self.asked.borrow_mut().push(args.join(" "));
            let mut answers = self.answers.borrow_mut();
            if answers.len() > 1 {
                answers.pop_front().unwrap()
            } else {
                answers.front().cloned().expect("an answer")
            }
        }
    }

    fn wait_for(workflow: Option<&str>, jobs: &[&str], minutes: u32) -> CheckWait {
        CheckWait::new(
            LoopTask {
                id: "2.2".into(),
                workflow: workflow.map(String::from),
                jobs: strings(jobs),
            },
            "feature/x".into(),
            "abc1234def".into(),
            minutes,
            Instant::now(),
        )
    }

    /// Step every second of the test clock to the end: how it ended, and after
    /// how many seconds.
    fn play(wait: &mut CheckWait, io: &FakeIo) -> (StepResult, u64) {
        let start = wait.started;
        for second in 0..4000 {
            let before = io.asked.borrow().len();
            let result = wait.step(start + Duration::from_secs(second), io);
            assert!(io.asked.borrow().len() <= before + 1, "one call a step");
            if result != StepResult::Waiting {
                assert_eq!(wait.stage, Stage::Done);
                return (result, second);
            }
        }
        panic!("the wait never ended: {wait:?}");
    }

    fn stopped(result: StepResult) -> StopCause {
        match result {
            StepResult::Stopped(cause, _) => cause,
            other => panic!("not a stop: {other:?}"),
        }
    }

    const PR: &str = r#"{"number":34,"url":"https://github.com/a/b/pull/34","state":"OPEN","headRefOid":"abc1234def"}"#;
    const PASS: &str =
        r#"[{"name":"app","bucket":"pass","link":"https://github.com/a/b/actions/runs/7/job/8"}]"#;
    const STARTED: &str = "https://github.com/a/b/actions/runs/7\n";

    #[test]
    fn a_pull_requests_green_must_hold_on_two_looks_at_the_pushed_commit() {
        let stale = PR.replace("abc1234def", "old");
        let part = PASS;
        let more = r#"[{"name":"app","bucket":"pending","link":""}]"#;
        let io = FakeIo::new(&[
            ran(0, PR),
            ran(0, &stale),
            ran(0, PR),
            ran(0, part),
            ran(0, PR),
            ran(8, more),
            ran(0, PASS),
            ran(0, PR),
            ran(0, PASS),
        ]);
        let mut wait = wait_for(None, &[], 60);
        let (result, _) = play(&mut wait, &io);
        let StepResult::Green(green) = result else {
            panic!("{result:?}");
        };
        assert_eq!(green.run_url, "https://github.com/a/b/actions/runs/7");
        assert_eq!(green.source, Source::PullRequest(34));
        assert_eq!(green.pushed, ["abc1234def"]);
        let asked = io.asked.borrow();
        assert_eq!(asked.iter().filter(|a| a.starts_with("pr view")).count(), 5);
        assert_eq!(
            asked
                .iter()
                .filter(|a| a.starts_with("pr checks 34"))
                .count(),
            4
        );
        assert_eq!(io.pushes.get(), 1);
    }

    #[test]
    fn a_started_run_is_green_only_when_it_ends_unless_jobs_are_named() {
        let going = r#"{"url":"u","status":"in_progress","conclusion":"","jobs":[{"name":"app","conclusion":"success"}]}"#;
        let ended = going
            .replace("in_progress", "completed")
            .replace("\"conclusion\":\"\"", "\"conclusion\":\"success\"");
        let io = FakeIo::new(&[ran(0, STARTED), ran(0, going), ran(0, &ended)]);
        let (result, _) = play(&mut wait_for(Some("app.yml"), &[], 60), &io);
        assert!(matches!(result, StepResult::Green(_)), "{result:?}");
        assert_eq!(io.asked.borrow().len(), 3);

        let io = FakeIo::new(&[ran(0, STARTED), ran(0, going)]);
        let (result, _) = play(&mut wait_for(Some("app.yml"), &["app"], 60), &io);
        assert!(matches!(result, StepResult::Green(_)), "{result:?}");
        assert_eq!(
            io.asked.borrow()[0],
            "workflow run app.yml --ref feature/x --repo github.com/a/b"
        );

        // Over without the job that counts: never green, never waited out, and
        // not called failed when nothing failed.
        let io = FakeIo::new(&[ran(0, STARTED), ran(0, &ended)]);
        let (result, second) = play(&mut wait_for(Some("app.yml"), &["web"], 60), &io);
        assert!(second < 60);
        assert_eq!(
            stopped(result),
            StopCause::NoChecks {
                pr: None,
                missing: strings(&["web"]),
                url: "https://github.com/a/b/actions/runs/7".into()
            }
        );
    }

    #[test]
    fn every_named_job_must_be_there() {
        let read = |bucket: &str| {
            let checks = [check("app", "pass"), check("lint", bucket)];
            read_checks(&checks, &strings(&["app", "web"]))
        };
        assert_eq!(read("pending"), ChecksRead::Pending);
        assert_eq!(read("pass"), ChecksRead::Empty);

        let view = |status: &str, result: &str| {
            let text = format!(
                r#"{{"url":"u","status":"{status}","conclusion":"{result}","jobs":[{{"name":"app","conclusion":"success"}}]}}"#
            );
            ran(0, &text)
        };
        let url = "https://github.com/a/b/actions/runs/7".to_string();
        for (result, cause) in [
            (
                "success",
                StopCause::NoChecks {
                    pr: None,
                    missing: strings(&["web"]),
                    url: url.clone(),
                },
            ),
            (
                "failure",
                StopCause::ChecksRed {
                    failed: strings(&["web (not in the run)"]),
                    url: url.clone(),
                },
            ),
            ("cancelled", StopCause::ChecksCanceled { url }),
        ] {
            let io = FakeIo::new(&[
                ran(0, STARTED),
                view("in_progress", ""),
                view("completed", result),
            ]);
            let (ended, _) = play(&mut wait_for(Some("app.yml"), &["app", "web"], 60), &io);
            assert_eq!(stopped(ended), cause);
            assert_eq!(io.asked.borrow().len(), 3, "not green while web is missing");
        }

        let io = FakeIo::new(&[ran(0, PR), ran(0, PR), ran(0, PASS)]);
        let (ended, _) = play(&mut wait_for(None, &["app", "web"], 60), &io);
        let cause = stopped(ended);
        assert_eq!(cause, no_checks(&["web"]));
        assert_eq!(
            reason(&cause, 2),
            "Phase 2 is built and pushed, but no check was found for web."
        );
        assert_eq!(
            line(&cause, 2),
            "Pull request #34 shows no check for web on Phase 2's commit"
        );
        assert!(evidence(&cause, None).contains("- web\n"));
    }

    fn no_checks(missing: &[&str]) -> StopCause {
        StopCause::NoChecks {
            pr: Some(34),
            missing: strings(missing),
            url: "https://github.com/a/b/pull/34".into(),
        }
    }

    #[test]
    fn a_green_after_the_pull_request_moved_on_never_counts() {
        let moved = PR.replace("abc1234def", "fff9999aaa");
        let io = FakeIo::new(&[
            ran(0, PR),
            ran(0, PR),
            ran(0, PASS),
            ran(0, &moved),
            ran(0, PASS),
        ]);
        let (result, _) = play(&mut wait_for(None, &[], 60), &io);
        let cause = stopped(result);
        assert_eq!(
            line(&cause, 2),
            "Phase 2's checks were not counted: pull request #34 is on commit fff9999, not abc1234"
        );
        assert_eq!(
            reason(&cause, 2),
            "Phase 2 is built and pushed, but its checks belong to another commit."
        );
    }

    #[test]
    fn a_pending_exit_with_no_list_is_not_no_checks() {
        for jobs in [&[][..], &["app"][..]] {
            let io = FakeIo::new(&[ran(0, PR), ran(0, PR), ran(8, "")]);
            let (result, second) = play(&mut wait_for(None, jobs, 10), &io);
            assert_eq!(second, 600);
            assert!(matches!(
                stopped(result),
                StopCause::ChecksTimeout { minutes: 10, .. }
            ));
        }
    }

    #[test]
    fn past_the_limit_one_last_look_decides() {
        const PENDING: &str = r#"[{"name":"app","bucket":"pending","link":""}]"#;
        // The next look after `first` comes an hour late, as after a sleep.
        let late = |workflow: Option<&str>, first: &[ToolRun], then: &[ToolRun]| {
            let io = FakeIo::new(&[first, then].concat());
            let mut wait = wait_for(workflow, &[], 60);
            let start = wait.started;
            let mut second = 0;
            while io.answers.borrow().len() > then.len() {
                let result = wait.step(start + Duration::from_secs(second), &io);
                assert_eq!(result, StepResult::Waiting);
                second += 1;
            }
            for second in 7200..7300 {
                let result = wait.step(start + Duration::from_secs(second), &io);
                if result != StepResult::Waiting {
                    return result;
                }
            }
            panic!("the wait never ended: {wait:?}");
        };
        let before = [ran(0, PR), ran(0, PR), ran(8, PENDING)];
        let done = late(None, &before, &[ran(0, PASS), ran(0, PR), ran(0, PASS)]);
        assert!(matches!(done, StepResult::Green(_)), "{done:?}");
        let ended = r#"{"url":"u","status":"completed","conclusion":"success","jobs":[{"name":"app","conclusion":"success"}]}"#;
        let going = ended
            .replace("completed", "in_progress")
            .replace("success", "");
        let started = [ran(0, STARTED), ran(0, &going)];
        let done = late(Some("app.yml"), &started, &[ran(0, ended)]);
        assert!(matches!(done, StepResult::Green(_)), "{done:?}");

        // Still running, or one failed call at the end: the limit is the cause.
        for last in [ran(8, PENDING), ran(1, "dial tcp: no route")] {
            let done = stopped(late(None, &before, &[last]));
            assert!(
                matches!(done, StopCause::ChecksTimeout { minutes: 60, .. }),
                "{done:?}"
            );
        }

        // Nothing was there early on and the last look failed: nobody knows
        // whether something came since, so the failed call is the cause.
        let offline = "dial tcp: no route";
        let no_list = [ran(0, PR), ran(0, PR), ran(0, "[]")];
        let no_run = [ran(0, ""), ran(0, "[]")];
        for (workflow, first) in [(None, &no_list[..]), (Some("app.yml"), &no_run[..])] {
            let done = stopped(late(workflow, first, &[ran(1, offline)]));
            let StopCause::HostTool {
                problem, message, ..
            } = done
            else {
                panic!("not a host tool stop: {done:?}");
            };
            assert_eq!(problem, HostProblem::Unreachable);
            assert_eq!(message, offline);
        }
    }

    #[test]
    fn a_run_on_another_commit_never_counts() {
        let other = r#"{"url":"u","status":"completed","conclusion":"success","headSha":"fff","jobs":[{"name":"app","conclusion":"success"}]}"#;
        let io = FakeIo::new(&[ran(0, STARTED), ran(0, other)]);
        let (result, _) = play(&mut wait_for(Some("app.yml"), &[], 60), &io);
        let StopCause::HostTool {
            message, problem, ..
        } = stopped(result)
        else {
            panic!("not a host tool stop");
        };
        assert_eq!(problem, HostProblem::OtherCommit);
        assert_eq!(message, "the started run is on commit fff, not abc1234");
    }

    #[test]
    fn the_shortest_wait_limit_keeps_each_stop_its_own() {
        let io = FakeIo::new(&[ran(0, "Created"), ran(0, "[]")]);
        let (result, second) = play(&mut wait_for(Some("app.yml"), &[], 5), &io);
        assert_eq!(second, 300);
        assert_eq!(
            stopped(result),
            StopCause::RunMissing {
                page: "https://github.com/a/b/actions/workflows/app.yml".into()
            }
        );
        let checks = |list: &str| {
            let io = FakeIo::new(&[ran(0, PR), ran(0, PR), ran(0, list)]);
            stopped(play(&mut wait_for(None, &[], 5), &io).0)
        };
        assert_eq!(checks("[]"), no_checks(&[]));
        assert!(matches!(
            checks(r#"[{"name":"app","bucket":"pending","link":""}]"#),
            StopCause::ChecksTimeout { minutes: 5, .. }
        ));
    }

    #[test]
    fn a_hand_start_is_made_once_even_when_it_fails() {
        let io = FakeIo::new(&[ran(1, "HTTP 422: no workflow_dispatch"), ran(0, "[]")]);
        let (result, second) = play(&mut wait_for(Some("app.yml"), &[], 60), &io);
        assert!((300..330).contains(&second), "{second}");
        assert_eq!(
            stopped(result),
            StopCause::HostTool {
                program: "gh".into(),
                problem: HostProblem::Unreachable,
                message: "HTTP 422: no workflow_dispatch".into(),
                pushed: true
            }
        );
        let io2 = FakeIo::new(&[ran(0, "Created"), ran(0, "[]")]);
        let (result, second) = play(&mut wait_for(Some("app.yml"), &[], 60), &io2);
        assert!((300..330).contains(&second), "{second}");
        assert_eq!(
            stopped(result),
            StopCause::RunMissing {
                page: "https://github.com/a/b/actions/workflows/app.yml".into()
            }
        );
        for io in [io, io2] {
            let asked = io.asked.borrow();
            let starts = asked.iter().filter(|a| a.starts_with("workflow run"));
            assert_eq!(starts.count(), 1);
        }
    }

    #[test]
    fn a_failing_call_is_tried_for_five_minutes_and_an_answer_starts_the_count_again() {
        let off = ran(1, "dial tcp: no route");
        let mut answers = vec![ran(0, PR), ran(0, PR)];
        answers.extend(vec![off.clone(); 15]);
        answers.push(ran(8, r#"[{"name":"app","bucket":"pending","link":""}]"#));
        answers.extend(vec![off.clone(); 15]);
        answers.push(ran(0, PASS));
        let (result, _) = play(&mut wait_for(None, &[], 60), &FakeIo::new(&answers));
        assert!(matches!(result, StepResult::Green(_)), "{result:?}");

        // Before the push: nothing leaves after an unclear answer.
        let io = FakeIo::new(&[off]);
        let (result, second) = play(&mut wait_for(None, &[], 60), &io);
        assert_eq!(second, 300);
        assert_eq!(io.pushes.get(), 0);
        assert_eq!(
            stopped(result),
            StopCause::HostTool {
                program: "gh".into(),
                problem: HostProblem::Unreachable,
                message: "dial tcp: no route".into(),
                pushed: false
            }
        );
    }

    #[test]
    fn a_push_that_never_got_through_is_tried_again_and_a_refused_one_is_not() {
        let io = FakeIo::new(&[ran(0, STARTED), ran(1, "")]);
        *io.push.borrow_mut() = [ran(128, "fatal: unable to access"), ran(0, "")].into();
        let mut wait = wait_for(Some("app.yml"), &[], 60);
        let (result, _) = play(&mut wait, &io);
        assert_eq!(io.pushes.get(), 2);
        assert!(matches!(
            stopped(result),
            StopCause::HostTool { pushed: true, .. }
        ));

        let io = FakeIo::new(&[ran(0, STARTED)]);
        *io.push.borrow_mut() = [ran(
            1,
            "lint failed\nerror: failed to push some refs to 'origin'",
        )]
        .into();
        let (result, _) = play(&mut wait_for(Some("app.yml"), &[], 60), &io);
        assert_eq!(
            stopped(result),
            StopCause::PushRefused("lint failed".into())
        );
        assert_eq!(io.pushes.get(), 1);
    }

    #[test]
    fn an_unknown_remote_and_an_unreadable_answer_stop_at_once() {
        let mut io = FakeIo::new(&[ran(0, "<html>")]);
        let (result, second) = play(&mut wait_for(None, &[], 60), &io);
        assert_eq!(second, 0);
        assert!(matches!(
            stopped(result),
            StopCause::HostTool {
                problem: HostProblem::Unreadable,
                pushed: false,
                ..
            }
        ));
        io.remote = Some("https://gitlab.com/a/b");
        let (result, _) = play(&mut wait_for(None, &[], 60), &io);
        assert!(matches!(
            stopped(result),
            StopCause::HostTool {
                problem: HostProblem::UnknownHost,
                ..
            }
        ));
        assert_eq!(io.pushes.get(), 0);
    }

    // ------------------------------------------------------- the phase file

    /// The wait Continue building starts after a red with nothing new.
    fn after_a_red(answers: &[ToolRun]) -> (CheckWait, FakeIo) {
        let io = FakeIo::new(&[&[ran(0, STARTED)], answers].concat());
        let mut first = wait_for(Some("app.yml"), &["app"], 60);
        let red = StopCause::ChecksRed {
            failed: strings(&["app"]),
            url: String::new(),
        };
        for second in 0..3 {
            first.step(first.started + Duration::from_secs(second), &io);
        }
        let at = ResumeWait {
            phase: 2,
            part: first.stopped_part(&red),
            task: first.task.clone(),
            entry: Value::Null,
            local: "abc1234def".into(),
            remote: "abc1234def".into(),
            new_work: false,
        };
        (CheckWait::resume(&at, 60, Instant::now()), io)
    }

    #[test]
    fn a_line_that_names_another_workflow_leaves_the_old_run_behind() {
        let (first, _) = after_a_red(&[ran(0, "")]);
        let red = StopCause::ChecksRed {
            failed: Vec::new(),
            url: String::new(),
        };
        let part = first.stopped_part(&red);
        assert_eq!(part.resume.run_id, Some(7));
        let resume = |workflow: &str| {
            let at = ResumeWait {
                phase: 2,
                part: part.clone(),
                task: LoopTask {
                    workflow: Some(workflow.into()),
                    ..first.task.clone()
                },
                entry: Value::Null,
                local: "abc1234def".into(),
                remote: "abc1234def".into(),
                new_work: false,
            };
            CheckWait::resume(&at, 60, Instant::now())
        };
        let same = resume("app.yml");
        assert_eq!(same.stage, Stage::Wait);
        assert!(same.still_red());
        let mut other = resume("web.yml");
        assert_eq!((other.stage, &other.run), (Stage::Lookup, &None));
        assert!(!other.still_red());
        let io = FakeIo::new(&[ran(0, STARTED)]);
        for second in 0..2 {
            other.step(other.started + Duration::from_secs(second), &io);
        }
        assert_eq!(io.pushes.get(), 0, "the commit is pushed already");
        assert!(io.asked.borrow()[0].starts_with("workflow run web.yml"));
    }

    #[test]
    fn a_red_is_the_same_one_until_a_rerun_shows() {
        let job = |conclusion: &str| {
            let status = if conclusion.is_empty() {
                "in_progress"
            } else {
                "completed"
            };
            ran(
                0,
                &serde_json::json!({ "status": status, "conclusion": conclusion, "headSha": "abc1234def",
                    "jobs": [{ "name": "app", "conclusion": conclusion }] })
                .to_string(),
            )
        };
        let (mut wait, io) = after_a_red(&[job("failure")]);
        let (result, seconds) = play(&mut wait, &io);
        assert!(matches!(stopped(result), StopCause::ChecksRed { .. }));
        assert_eq!(seconds, 0);
        assert!(wait.still_red());
        assert!(io
            .asked
            .borrow()
            .iter()
            .skip(1)
            .all(|a| a.contains("run view 7")));

        let (mut wait, io) = after_a_red(&[job(""), job("failure")]);
        let (result, seconds) = play(&mut wait, &io);
        assert!(matches!(stopped(result), StopCause::ChecksRed { .. }));
        assert_eq!(seconds, 15);
        assert!(!wait.still_red(), "the rerun's own red");
    }

    #[test]
    fn the_note_goes_at_the_end_of_the_notes_or_makes_them() {
        for (before, after) in [
            (
                "# P\n\n## Notes\n\n- One\n\n## Phase Completion Summary\n\nx\n",
                "# P\n\n## Notes\n\n- One\nNEW\n\n## Phase Completion Summary\n\nx\n",
            ),
            (
                "## Notes\n\nSome prose.\n## Next\n",
                "## Notes\n\nSome prose.\n\nNEW\n\n## Next\n",
            ),
            ("## Notes\n", "## Notes\n\nNEW\n"),
            (
                "# P\n\n## Phase Completion Summary\n\nx\n",
                "# P\n\n## Notes\n\nNEW\n\n## Phase Completion Summary\n\nx\n",
            ),
            (
                "# P\r\n\r\ntext\r\n",
                "# P\r\n\r\ntext\r\n\r\n## Notes\r\n\r\nNEW\r\n",
            ),
            (
                "```\n## Notes\n```\n",
                "```\n## Notes\n```\n\n## Notes\n\nNEW\n",
            ),
        ] {
            assert_eq!(with_note(before, "NEW"), after, "{before}");
        }
    }

    #[test]
    fn only_the_tasks_own_open_box_is_ticked() {
        let text = "```\n- [ ] **Task 2.1:** Example\n```\r\n- [ ] **Task 2.10:** B\r\n- [ ] **Task 2.1:** A\r\n";
        assert_eq!(
            with_tick(text, "2.1").unwrap(),
            "```\n- [ ] **Task 2.1:** Example\n```\r\n- [ ] **Task 2.10:** B\r\n- [x] **Task 2.1:** A\r\n"
        );
        assert!(with_tick("- [x] **Task 2.1:** A\n", "2.1").is_err());
    }
}
