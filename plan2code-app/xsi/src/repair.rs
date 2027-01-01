//! Repairing a run that clashes when the `XSI` branch is made again: in a
//! short-lived worktree on the branch as it stands, the run is applied with
//! conflict markers, and ONE fresh agent makes it fit, with the prompt that
//! worked 5 of 5 times in the trial. The repair is accepted only when no
//! marker is left, `HEAD` did not move, the agent's report is complete and
//! the guard passes; it is then committed as one change.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use plan2code_app_lib::agents::Agent;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agent_runner::{self, AgentJob, AwakeTime, Outcome, RunContext, Timing};
use crate::checks::{copy_private_files, Scratch};
use crate::git::{self, Options};
use crate::guard;
use crate::project_copy::{cut_links_out, identity, CopyOf};
use crate::settings::ProjectSettings;

/// The most agent time one repair may take. The checks come on top.
pub const REPAIR_LIMIT: Duration = Duration::from_secs(30 * 60);
/// Where the agent leaves its report, inside the worktree.
pub const REPORT_FILE: &str = "specs/_xsi/repair.json";

/// A run as one whole change: what it was built on and its last commit.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunCommits {
    pub base: String,
    pub head: String,
    /// The message a moved or repaired run is committed with; empty takes the
    /// head commit's own.
    pub message: String,
}

/// What the repair agent did to one file.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FileReport {
    pub file: String,
    pub did: String,
    pub dropped: String,
    pub why: String,
}

/// The agent's `repair.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RepairReport {
    pub files: Vec<FileReport>,
    pub unsure: Vec<String>,
    pub still_does_its_job: bool,
    pub reason: String,
}

/// A repair that was accepted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repaired {
    /// The run as one commit on top of the branch as it stood.
    pub commit: String,
    pub report: RepairReport,
    /// The canvas boards put back before the commit was made.
    pub boards: Vec<String>,
}

/// Starts the one fresh agent a repair needs.
pub trait RepairAgent {
    /// The exact commands the agent runs to say it is done or could not.
    fn signals(&self) -> (String, String);
    /// Run the agent in `folder` with `prompt`; it is ended after `limit`.
    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome;
    /// The person stopped what the repair is for: its outcome says nothing.
    fn stopped(&self) -> bool {
        false
    }
}

/// The project's own agent, through the agent runner.
pub struct RunnerAgent {
    pub agent: Agent,
    /// The repair strength (Best by default).
    pub strength: String,
    pub ctx: RunContext,
    /// The run's folder, for its screens.
    pub run_dir: PathBuf,
    /// Set to stop: the repair agent going ends at once.
    pub halt: Arc<AtomicBool>,
}

/// Run `job` through the agent runner and end it once `limit` has passed
/// (time asleep does not count) or `halt` is set.
pub fn run_limited(
    job: &AgentJob,
    ctx: &RunContext,
    limit: Duration,
    halt: &Arc<AtomicBool>,
) -> Outcome {
    let running = match agent_runner::start(job, ctx) {
        Ok(running) => running,
        Err(why) => return Outcome::Crashed(why),
    };
    let stop = running.stop_handle();
    // Asked now: an agent that ended has no id anymore.
    let pid = running.process_id();
    agent_runner::note_process(&job.run_dir, pid);
    let over = Arc::new(AtomicBool::new(false));
    let watch = Arc::clone(&over);
    let halt = Arc::clone(halt);
    let mut awake = AwakeTime::start();
    thread::spawn(move || {
        while !watch.load(Ordering::SeqCst) {
            if awake.look() >= limit || halt.load(Ordering::SeqCst) {
                stop.store(true, Ordering::SeqCst);
                return;
            }
            thread::sleep(Duration::from_millis(200));
        }
    });
    let outcome = agent_runner::wait_for(&running, &Timing::default());
    over.store(true, Ordering::SeqCst);
    agent_runner::forget_process(&job.run_dir, pid);
    outcome
}

impl RepairAgent for RunnerAgent {
    fn signals(&self) -> (String, String) {
        (
            agent_runner::done_command(&self.ctx.tool),
            agent_runner::failed_command(&self.ctx.tool),
        )
    }

    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome {
        let job = AgentJob {
            agent: self.agent.clone(),
            strength: self.strength.clone(),
            effort: None,
            prompt: prompt.to_string(),
            folder: folder.to_path_buf(),
            read_only: false,
            extra_env: Vec::new(),
            run_dir: self.run_dir.clone(),
            step: "repair".into(),
        };
        run_limited(&job, &self.ctx, limit, &self.halt)
    }

    fn stopped(&self) -> bool {
        self.halt.load(Ordering::SeqCst)
    }
}

/// A usage limit's words, with when it ends, if the agent said.
pub type Limit = (String, Option<chrono::DateTime<chrono::Utc>>);

/// An agent for repairs that counts as stopped once it reached its usage
/// limit: a limit says nothing about the run it was repairing, so the rebuild
/// ends there with nothing decided, and [`StopsAtLimit::limit`] says why.
pub struct StopsAtLimit<'a> {
    agent: &'a dyn RepairAgent,
    limit: std::sync::Mutex<Option<Limit>>,
}

impl<'a> StopsAtLimit<'a> {
    pub fn new(agent: &'a dyn RepairAgent) -> StopsAtLimit<'a> {
        StopsAtLimit {
            agent,
            limit: Default::default(),
        }
    }

    /// The limit it reached, if it did.
    pub fn limit(&self) -> Option<Limit> {
        self.limit.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

impl RepairAgent for StopsAtLimit<'_> {
    fn signals(&self) -> (String, String) {
        self.agent.signals()
    }

    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome {
        let outcome = self.agent.run(folder, prompt, limit);
        if let Outcome::AtLimit { message, until } = &outcome {
            *self.limit.lock().unwrap_or_else(|p| p.into_inner()) = Some((
                message.clone(),
                until.map(|u| u.with_timezone(&chrono::Utc)),
            ));
        }
        outcome
    }

    fn stopped(&self) -> bool {
        self.limit().is_some() || self.agent.stopped()
    }
}

/// One repair to make.
pub struct RepairJob<'a> {
    pub copy: &'a CopyOf,
    pub project: &'a ProjectSettings,
    /// The branch as it stands: main plus the runs before this one.
    pub current: &'a str,
    pub run: &'a RunCommits,
    /// Runs this one was built on that are no longer under it.
    pub left_out: &'a [RunCommits],
    /// Where the repair works: [`repair_folder`] for a rebuild, a folder of
    /// its own for Approve, which may run at the same time.
    pub worktree: PathBuf,
    pub limit: Duration,
}

/// The short-lived worktree a repair works in.
pub fn repair_folder(copy: &CopyOf) -> PathBuf {
    copy.copies.join(".repair").join(&copy.name)
}

fn said(error: git::GitError) -> String {
    error.to_string()
}

/// The run's commits as one: its head's files on top of its base.
fn as_one_commit(folder: &Path, run: &RunCommits) -> Result<String, String> {
    git::text_with(
        folder,
        &[
            "commit-tree",
            &format!("{}^{{tree}}", run.head),
            "-p",
            &run.base,
            "-m",
            "XSI: the run as one change",
        ],
        &identity(Options::default()),
    )
    .map_err(said)
}

/// The message a moved or repaired run is committed with.
pub fn message_of(folder: &Path, run: &RunCommits) -> Result<String, String> {
    if !run.message.trim().is_empty() {
        return Ok(run.message.clone());
    }
    git::text(folder, &["log", "-1", "--format=%B", &run.head]).map_err(said)
}

/// `options` carrying the head commit's author, and XSI as the committer.
pub fn author_of(folder: &Path, head: &str, options: Options) -> Result<Options, String> {
    let who = git::text(
        folder,
        &[
            "log",
            "-1",
            "--format=%an%x00%ae%x00%ad",
            "--date=raw",
            head,
        ],
    )
    .map_err(said)?;
    let mut parts = who.split('\0');
    let (name, email, date) = (
        parts.next().unwrap_or_default().to_string(),
        parts.next().unwrap_or_default().to_string(),
        parts.next().unwrap_or_default().to_string(),
    );
    Ok(identity(options)
        .with_env("GIT_AUTHOR_NAME", name)
        .with_env("GIT_AUTHOR_EMAIL", email)
        .with_env("GIT_AUTHOR_DATE", date))
}

/// The prompt the trial's repairs were made with.
pub fn prompt(job: &RepairJob, clashes: &[String], signals: &(String, String)) -> String {
    let left_out = if job.left_out.is_empty() {
        format!(
            "- Nothing was left out: main moved on under it. What changed under it: git diff {} {}",
            job.run.base, job.current
        )
    } else {
        job.left_out
            .iter()
            .map(|run| {
                format!(
                    "- The change that was LEFT OUT, and must stay out: git diff {} {}",
                    run.base, run.head
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    format!(
        "You were started by a program called XSI, not by a person. Nobody will answer questions, so decide yourself.

This folder is a working copy of a project. XSI keeps a stack of finished changes and puts them on top of the project's main branch again before every run. One change no longer fits where it now goes. Your job is to make it fit.

- Main, where you are now: {current}
{left_out}
- The change to KEEP: git diff {base} {head}

XSI already applied the change to keep. These files clash and hold conflict markers (diff3 style):
{clashes}

Rules:
1. Read AGENTS.md, if there is one, then both changes, before you edit.
2. The result must do everything the change to keep does, as far as that makes sense without what was left out, and must contain nothing that belongs only to what was left out. When a part of the change to keep only makes sense with what was left out, drop that part and say so.
3. Files that did not clash can still be wrong: look for code, tests or docs that rely on something the left-out change added.
4. Change nothing else. Do not touch the changelog or any version number.
5. Run only the tests that cover the files you touched. XSI runs the full checks afterwards.
6. Do not commit, stash, switch branches or push. Write nothing outside this folder. Leave no conflict marker behind.
7. If it cannot be repaired honestly, stop and say why. Never invent a test result.

When you are done, write {report} as JSON:
{{\"files\": [{{\"file\": \"<a clashing file>\", \"did\": \"<what you did>\", \"dropped\": \"<what you dropped, or empty>\", \"why\": \"<why>\"}}], \"unsure\": [\"<what you are unsure about>\"], \"stillDoesItsJob\": true or false, \"reason\": \"<whether the change still does what it was built for, and why>\"}}
List every clashing file in \"files\". Then run, as a command by itself:
{done}
If it cannot be repaired, run instead:
{failed}",
        current = job.current,
        base = job.run.base,
        head = job.run.head,
        clashes = clashes.iter().map(|f| format!("- {f}")).collect::<Vec<_>>().join("\n"),
        report = REPORT_FILE,
        done = signals.0,
        failed = signals.1,
    )
}

/// Read the agent's report: `None` when it is missing, does not read, says
/// nothing about whether the run still does its job, or leaves out a
/// clashing file or what it did there.
pub fn read_report(folder: &Path, clashes: &[String]) -> Option<RepairReport> {
    let text = std::fs::read_to_string(folder.join(REPORT_FILE)).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    let still = match value.get("stillDoesItsJob")? {
        Value::Bool(b) => *b,
        Value::String(s) if s.eq_ignore_ascii_case("yes") => true,
        Value::String(s) if s.eq_ignore_ascii_case("no") => false,
        _ => return None,
    };
    let mut plain = value.clone();
    plain["stillDoesItsJob"] = Value::Bool(still);
    let report: RepairReport = serde_json::from_value(plain).ok()?;
    if report.reason.trim().is_empty() {
        return None;
    }
    let named = |file: &String| {
        report
            .files
            .iter()
            .any(|f| &f.file == file && !f.did.trim().is_empty())
    };
    clashes.iter().all(named).then_some(report)
}

/// The first file of `files` in `folder` that still holds a conflict marker.
pub fn marker_left(folder: &Path, files: &[String]) -> Option<String> {
    files
        .iter()
        .find(|file| {
            std::fs::read(folder.join(file)).is_ok_and(|bytes| {
                String::from_utf8_lossy(&bytes).lines().any(|line| {
                    ["<<<<<<< ", ">>>>>>> ", "||||||| "]
                        .iter()
                        .any(|m| line.starts_with(m))
                        || line == "<<<<<<<"
                        || line == ">>>>>>>"
                })
            })
        })
        .cloned()
}

/// Repair `job.run` on top of `job.current` with one fresh agent. The new
/// commit and the agent's report, or why the repair was not accepted.
pub fn repair(job: &RepairJob, agent: &dyn RepairAgent) -> Result<Repaired, String> {
    let folder = &job.copy.folder;
    let scratch = Scratch::new(folder, &job.worktree, job.current)?;
    let path = scratch.path.clone();
    copy_private_files(folder, &path, &job.project.private_files);
    let one = as_one_commit(folder, job.run)?;
    let _ = git::git(
        &path,
        &[
            "-c",
            "merge.conflictStyle=diff3",
            "cherry-pick",
            "--no-commit",
            &one,
        ],
    );
    let clashes = git::git(&path, &["diff", "--name-only", "--diff-filter=U", "-z"])
        .map(|out| git::split_z(&out.stdout))
        .map_err(said)?;

    let started = Instant::now();
    let outcome = agent.run(&path, &prompt(job, &clashes, &agent.signals()), job.limit);
    let links = cut_links_out(&path, &["HEAD"])?;
    // Only a repair that was ended: one that finished across a sleep counts.
    if outcome == Outcome::Stopped && started.elapsed() >= job.limit {
        return Err(format!(
            "The repair took over {} minutes.",
            job.limit.as_secs().div_ceil(60)
        ));
    }
    match outcome {
        Outcome::Done => {}
        Outcome::Failed(why) => return Err(format!("The repair agent could not repair it: {why}")),
        Outcome::Crashed(why) => return Err(format!("The repair agent stopped: {why}")),
        Outcome::Silent => return Err("The repair agent went silent.".into()),
        Outcome::AtLimit { message, .. } => {
            return Err(format!(
                "The repair agent reached its usage limit: {message}"
            ))
        }
        Outcome::Stopped => return Err("The repair was stopped.".into()),
    }

    if let Some(link) = links.first() {
        return Err(format!(
            "The repair agent made {link}, a link that points outside the copy."
        ));
    }
    let head = git::text(&path, &["rev-parse", "HEAD"]).map_err(said)?;
    if head != job.current {
        return Err("The repair agent moved HEAD, so its repair was not used.".into());
    }
    let Some(report) = read_report(&path, &clashes) else {
        return Err(format!(
            "The repair agent left no complete report in {REPORT_FILE}."
        ));
    };
    // Out of the cherry-pick: the index back to HEAD, the files as the agent
    // left them.
    let _ = git::git(&path, &["cherry-pick", "--quit"]);
    git::git(&path, &["reset", "-q"]).map_err(said)?;
    let _ = std::fs::remove_file(path.join(REPORT_FILE));
    let _ = std::fs::remove_dir(path.join("specs/_xsi"));

    // The repair's commit holds no board either.
    let boards = guard::put_back_boards(&path, job.project)?;
    let changed = guard::changed_files(&path)?;
    let names: Vec<String> = changed.iter().map(|c| c.path.clone()).collect();
    if let Some(file) = marker_left(&path, &names) {
        return Err(format!("A conflict marker is left in {file}."));
    }
    let result = guard::check(&path, job.project, job.current, &changed)?;
    if !result.passed() {
        return Err(result.line());
    }

    let index = std::env::temp_dir().join(format!(
        "xsi-repair-{}-{}.index",
        std::process::id(),
        crate::door::random_key()
    ));
    let options = Options::default().with_index(&index);
    let tree = (|| {
        git::git_with(&path, &["read-tree", "HEAD"], &options).map_err(said)?;
        git::git_with(&path, &["add", "-A", "--", "."], &options).map_err(said)?;
        git::text_with(&path, &["write-tree"], &options).map_err(said)
    })();
    let _ = std::fs::remove_file(&index);
    let tree = tree?;
    let message = message_of(folder, job.run)?;
    let commit = git::text_with(
        folder,
        &["commit-tree", &tree, "-p", job.current, "-m", &message],
        &author_of(folder, &job.run.head, Options::default())?,
    )
    .map_err(said)?;
    drop(scratch);
    Ok(Repaired {
        commit,
        report,
        boards,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_report_must_name_every_clash_and_say_whether_it_still_works() {
        let dir = std::env::temp_dir().join(format!("xsi-repair-report-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("specs/_xsi")).unwrap();
        let write = |text: &str| std::fs::write(dir.join(REPORT_FILE), text).unwrap();
        let clashes = vec!["a.js".to_string()];
        assert_eq!(read_report(&dir, &clashes), None, "no file");
        write(
            r#"{"files":[{"file":"a.js","did":"merged"}],"stillDoesItsJob":"yes","reason":"all there"}"#,
        );
        let report = read_report(&dir, &clashes).unwrap();
        assert!(report.still_does_its_job);
        write(
            r#"{"files":[{"file":"a.js","did":"kept main's"}],"stillDoesItsJob":"no","reason":"little left"}"#,
        );
        assert!(!read_report(&dir, &clashes).unwrap().still_does_its_job);
        write(r#"{"files":[{"file":"a.js"}],"stillDoesItsJob":"no","reason":"little left"}"#);
        assert_eq!(read_report(&dir, &clashes), None, "nothing said it did");
        write(r#"{"files":[{"file":"a.js","did":" "}],"stillDoesItsJob":true,"reason":"x"}"#);
        assert_eq!(read_report(&dir, &clashes), None, "a blank did");
        write(r#"{"files":[],"stillDoesItsJob":true,"reason":"x"}"#);
        assert_eq!(read_report(&dir, &clashes), None, "a.js is not named");
        write(r#"{"files":[{"file":"a.js"}],"reason":"x"}"#);
        assert_eq!(read_report(&dir, &clashes), None, "no answer");
        write(r#"{"files":[{"file":"a.js"}],"stillDoesItsJob":true,"reason":" "}"#);
        assert_eq!(read_report(&dir, &clashes), None, "no reason");
        std::fs::write(dir.join("a.js"), "one\n<<<<<<< ours\ntwo\n").unwrap();
        std::fs::write(dir.join("b.js"), "a <<<<<<< in the middle\n").unwrap();
        assert_eq!(marker_left(&dir, &["b.js".into()]), None);
        assert_eq!(
            marker_left(&dir, &["b.js".into(), "a.js".into()]),
            Some("a.js".into())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
