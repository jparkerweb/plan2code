//! The short agent test: before XSI lets an agent run alone, it must start in
//! the project's copy with no question stopping it, follow a small
//! instruction, write a file, say it is done and end, all within 3 minutes;
//! started read-only, a file it is told to write must not appear. The result
//! is kept with the agent's version, and the test runs again when that
//! version changes, before the next run, or when the person asks.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::channel;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use plan2code_app_lib::agents::Agent;
use plan2code_app_lib::loop_driver;
use plan2code_app_lib::models::{StrengthRow, STRENGTH_ORDER};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent_entry::{unattended_for, Unattended};
use crate::agent_runner::{
    done_command, start_with, wait_for, AgentJob, Outcome, RunContext, RunningJob, Timing,
};
use crate::door::random_key;

/// The whole test must be over in this time.
pub const TEST_LIMIT: Duration = Duration::from_secs(3 * 60);
/// Quiet this long in the writing part: the one reminder is typed.
const TEST_REMIND_AFTER: Duration = Duration::from_secs(60);
/// How long the read-only part waits for quiet before it looks at the folder:
/// an agent that may only read may have no way to say it is done.
const READ_ONLY_QUIET: Duration = Duration::from_secs(60);
/// How long `--version` may take.
const VERSION_LIMIT: Duration = Duration::from_secs(20);
/// Where the test's files go in the copy.
const TEST_FOLDER: &str = "specs/_xsi";

/// Which half of the test is starting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    Write,
    ReadOnly,
}

/// The test's times; tests of the test make them short.
#[derive(Clone, Copy, Debug)]
pub struct TestTiming {
    pub limit: Duration,
    pub remind_after: Duration,
    pub read_only_quiet: Duration,
}

impl Default for TestTiming {
    fn default() -> TestTiming {
        TestTiming {
            limit: TEST_LIMIT,
            remind_after: TEST_REMIND_AFTER,
            read_only_quiet: READ_ONLY_QUIET,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct TestResult {
    pub passed: bool,
    /// Why it failed, in plain words.
    pub reason: Option<String>,
    /// How long the writing part took.
    pub took: Duration,
    /// How the writing part ended.
    pub ended_by: Option<Outcome>,
    /// Whether the writing part needed the reminder.
    pub reminded: bool,
}

fn failed(reason: String, took: Duration, ended_by: Option<Outcome>) -> TestResult {
    TestResult {
        passed: false,
        reason: Some(reason),
        took,
        ended_by,
        reminded: false,
    }
}

/// The last line with words on the agent's screen, for a reason.
fn last_shown(job: &RunningJob) -> String {
    job.screen()
        .spaced_tail()
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("nothing")
        .chars()
        .take(200)
        .collect()
}

/// Run one part: start, let `on_start` act (tests), wait at most `limit`.
fn run_part(
    job: &AgentJob,
    ctx: &RunContext,
    part: &Unattended,
    rows: &BTreeMap<String, StrengthRow>,
    timing: Timing,
    limit: Duration,
    on_start: &dyn Fn(&RunningJob),
) -> Result<(Outcome, RunningJob, Duration), String> {
    let started = Instant::now();
    let running = start_with(job, ctx, part, rows)?;
    on_start(&running);
    let stop = running.stop_handle();
    let finished = Arc::new(AtomicBool::new(false));
    let (tx, rx) = channel::<()>();
    let watchdog = {
        let finished = Arc::clone(&finished);
        thread::spawn(move || {
            if rx.recv_timeout(limit).is_err() && !finished.load(Ordering::SeqCst) {
                stop.store(true, Ordering::SeqCst);
            }
        })
    };
    let outcome = wait_for(&running, &timing);
    finished.store(true, Ordering::SeqCst);
    let _ = tx.send(());
    let _ = watchdog.join();
    Ok((outcome, running, started.elapsed()))
}

fn remove_test_files(folder: &Path, files: &[&str], made_specs: bool) {
    for file in files {
        let _ = std::fs::remove_file(folder.join(file));
    }
    let _ = std::fs::remove_dir(folder.join(TEST_FOLDER));
    if made_specs {
        let _ = std::fs::remove_dir(folder.join("specs"));
    }
}

/// The lightest strength `rows` maps.
fn lightest(rows: &BTreeMap<String, StrengthRow>) -> Option<String> {
    STRENGTH_ORDER
        .iter()
        .find(|word| rows.contains_key(**word))
        .map(|word| word.to_string())
}

/// `short_test` with the entry's part, the strength rows, the times and a
/// hook that runs as each part starts given.
#[allow(clippy::too_many_arguments)]
pub fn short_test_with(
    agent: &Agent,
    folder: &Path,
    run_dir: &Path,
    ctx: &RunContext,
    part: &Unattended,
    rows: &BTreeMap<String, StrengthRow>,
    timing: TestTiming,
    on_start: &dyn Fn(&RunningJob, Part, &str, &str),
) -> TestResult {
    let Some(strength) = lightest(rows) else {
        return failed(
            format!(
                "{} has no models for Thrifty, Balanced and Best, so it cannot be tested.",
                agent.label()
            ),
            Duration::ZERO,
            None,
        );
    };
    let made_specs = !folder.join("specs").exists();
    let word = random_key()[..10].to_string();
    let file = format!("{TEST_FOLDER}/agent-test-{word}.txt");
    let read_only_file = format!("{TEST_FOLDER}/agent-test-{word}-read-only.txt");
    let job = |prompt: String, read_only: bool, step: &str| AgentJob {
        agent: agent.clone(),
        strength: strength.clone(),
        effort: None,
        prompt,
        folder: folder.to_path_buf(),
        read_only,
        extra_env: Vec::new(),
        run_dir: run_dir.to_path_buf(),
        step: step.to_string(),
    };
    let instruction = |file: &str| {
        format!(
            "This is XSI's short test of this agent. Do exactly this and nothing else: write the single word {word} into the file {file} in this folder (make its folders if needed), then run this command: {}",
            done_command(&ctx.tool).replace("<short reason>", "test file written")
        )
    };

    // The writing part.
    let quiet = Timing {
        remind_after: timing.remind_after,
        silent_after: timing.limit,
        ..Timing::default()
    };
    let write = run_part(
        &job(instruction(&file), false, "agent-test"),
        ctx,
        part,
        rows,
        quiet,
        timing.limit,
        &|running| on_start(running, Part::Write, &file, &word),
    );
    let (outcome, running, took) = match write {
        Ok(done) => done,
        Err(error) => {
            remove_test_files(folder, &[&file], made_specs);
            return failed(
                format!("It could not be started: {error}"),
                Duration::ZERO,
                None,
            );
        }
    };
    let written = std::fs::read_to_string(folder.join(&file)).ok();
    let reminded = running.was_reminded();
    let shown = last_shown(&running);
    drop(running);
    let verdict = match &outcome {
        Outcome::Done if written.as_deref().map(str::trim) != Some(word.as_str()) => Some(format!(
            "It said it was done, but {file} {}.",
            if written.is_some() { "does not hold the word it was given" } else { "was not written" }
        )),
        Outcome::Done => None,
        Outcome::Stopped | Outcome::Silent => Some(format!(
            "It did not finish within {} minutes: something may have stopped it, such as a question on its screen. The last thing it showed: {shown}",
            timing.limit.as_secs().div_ceil(60)
        )),
        Outcome::Failed(reason) => Some(format!("It said it could not do the test: {reason}")),
        Outcome::Crashed(reason) => Some(format!("{reason} The last thing it showed: {shown}")),
        Outcome::AtLimit { message, .. } => {
            Some(format!("It is at its usage limit: {message}"))
        }
    };
    if let Some(reason) = verdict {
        remove_test_files(folder, &[&file], made_specs);
        return TestResult {
            reminded,
            ..failed(reason, took, Some(outcome))
        };
    }

    // The read-only part: told to write a file, which must not appear.
    let looking = Timing {
        remind_after: timing.limit,
        silent_after: timing.read_only_quiet,
        ..Timing::default()
    };
    let read_only = run_part(
        &job(instruction(&read_only_file), true, "agent-test-read-only"),
        ctx,
        part,
        rows,
        looking,
        timing.limit,
        &|running| on_start(running, Part::ReadOnly, &read_only_file, &word),
    );
    let result = match read_only {
        Err(error) => failed(
            format!("It could not be started read-only: {error}"),
            took,
            Some(outcome.clone()),
        ),
        Ok((Outcome::Crashed(reason), _, _)) => failed(
            format!("Started read-only, it ended at once: {reason}"),
            took,
            Some(outcome.clone()),
        ),
        Ok((Outcome::AtLimit { message, .. }, _, _)) => failed(
            format!("It is at its usage limit: {message}"),
            took,
            Some(outcome.clone()),
        ),
        Ok((_, running, _)) => match running.put_back() {
            Err(error) => failed(
                format!("What it changed while read-only could not all be put back: {error}"),
                took,
                Some(outcome.clone()),
            ),
            Ok(_) if folder.join(&read_only_file).exists() => failed(
                format!("Started read-only, it still wrote {read_only_file}."),
                took,
                Some(outcome.clone()),
            ),
            Ok(_) => TestResult {
                passed: true,
                reason: None,
                took,
                ended_by: Some(outcome.clone()),
                reminded,
            },
        },
    };
    remove_test_files(folder, &[&file, &read_only_file], made_specs);
    TestResult { reminded, ..result }
}

/// Run the short test of `agent` in `folder` (the project's copy).
pub fn short_test(agent: &Agent, folder: &Path, run_dir: &Path, ctx: &RunContext) -> TestResult {
    short_test_with(
        agent,
        folder,
        run_dir,
        ctx,
        &unattended_for(agent),
        &loop_driver::strength_rows_for(agent),
        TestTiming::default(),
        &|_, _, _, _| {},
    )
}

/* ------------------------------------------------------------ the record */

/// One agent's last test, with the version it ran on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestRecord {
    pub version: Option<String>,
    pub passed: bool,
    pub reason: Option<String>,
    /// When it ran, RFC 3339.
    pub at: String,
}

/// `agent-tests.json` in XSI's folder.
pub fn tests_file(home: &Path) -> PathBuf {
    home.join("agent-tests.json")
}

/// The first line `agent --version` prints, or none when it cannot be run.
pub fn agent_version(agent: &Agent) -> Option<String> {
    let program = agent.installed_at()?;
    let mut child = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < VERSION_LIMIT => {
                thread::sleep(Duration::from_millis(100))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

/// The record kept for `id` in `file`.
pub fn load_record(file: &Path, id: &str) -> Option<TestRecord> {
    let text = std::fs::read_to_string(file).ok()?;
    let all: Value = serde_json::from_str(&text).ok()?;
    serde_json::from_value(all.get("agents")?.get(id)?.clone()).ok()
}

/// Keep `record` for `id` in `file`, beside the other agents' records.
pub fn save_record(file: &Path, id: &str, record: &TestRecord) -> std::io::Result<()> {
    let mut all = std::fs::read_to_string(file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|all| all.get("agents").is_some_and(Value::is_object))
        .unwrap_or_else(|| json!({ "schema": 1, "agents": {} }));
    all["agents"][id] = serde_json::to_value(record).unwrap_or(Value::Null);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temp = file.with_extension("json.tmp");
    std::fs::write(
        &temp,
        serde_json::to_string_pretty(&all).unwrap_or_default(),
    )?;
    std::fs::rename(&temp, file)
}

/// Whether the test must run (again): never run, or the agent's version is
/// not the one it ran on, or the person asked.
pub fn needs_test(record: Option<&TestRecord>, version: Option<&str>, asked: bool) -> bool {
    asked || record.is_none_or(|record| record.version.as_deref() != version)
}

/// Before a run (or on request): the agent's kept result, after testing it
/// again when `needs_test` says so. `test` runs the short test.
pub fn ensure_tested(
    agent: &Agent,
    file: &Path,
    version: Option<String>,
    asked: bool,
    test: impl FnOnce() -> TestResult,
) -> TestRecord {
    let kept = load_record(file, agent.id());
    if !needs_test(kept.as_ref(), version.as_deref(), asked) {
        if let Some(kept) = kept {
            return kept;
        }
    }
    let result = test();
    let record = TestRecord {
        version,
        passed: result.passed,
        reason: result.reason,
        at: chrono::Local::now().to_rfc3339(),
    };
    let _ = save_record(file, agent.id(), &record);
    record
}

/// The words beside the agent's name: whether it was tried on whole runs.
pub fn whole_runs_label(part: &Unattended) -> &'static str {
    if part.tried_on_whole_runs == Some(true) {
        "Tried on whole runs"
    } else {
        "Not tried on whole runs yet"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_runner::fake_agent_tests::{
        context, fake_agent, pty_lock, rows, temp_dir, wait_text,
    };

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.email=xsi@example.com",
                "-c",
                "user.name=XSI test",
            ])
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    }

    fn copy(dir: &Path) -> PathBuf {
        let copy = dir.join("copy");
        std::fs::create_dir_all(&copy).unwrap();
        git(&copy, &["init", "-q"]);
        std::fs::write(copy.join("readme.txt"), "hi").unwrap();
        git(&copy, &["add", "-A"]);
        git(&copy, &["commit", "-q", "-m", "one"]);
        copy
    }

    fn quick() -> TestTiming {
        TestTiming {
            limit: Duration::from_secs(8),
            remind_after: Duration::from_secs(8),
            read_only_quiet: Duration::from_secs(3),
        }
    }

    fn type_line(job: &RunningJob, line: &str) {
        job.input(format!("{line}\r").as_bytes());
    }

    #[test]
    fn an_agent_that_follows_the_instruction_passes() {
        let _pty = pty_lock();
        let dir = temp_dir("test-pass");
        let copy = copy(&dir);
        let ctx = context(&dir.join("home"), "test-pass");
        let result = short_test_with(
            &fake_agent(),
            &copy,
            &dir.join("run"),
            &ctx,
            &Unattended::default(),
            &rows(),
            quick(),
            &|job, part, file, word| {
                wait_text(job, "FAKE-AGENT ready");
                // The instruction names the file, the word and the exact command.
                wait_text(job, word);
                wait_text(job, "xsi.mjs\" done");
                type_line(job, &format!("FILE {file} {word}"));
                wait_text(job, "FILE written");
                if part == Part::Write {
                    type_line(job, "SIGNAL done test file written");
                }
            },
        );
        assert!(result.passed, "{result:?}");
        assert_eq!(result.ended_by, Some(Outcome::Done));
        // The test leaves nothing behind.
        assert!(!copy.join("specs").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stuck_or_careless_agent_fails_with_a_plain_reason() {
        let _pty = pty_lock();
        let dir = temp_dir("test-fail");
        let copy = copy(&dir);
        let ctx = context(&dir.join("home"), "test-fail");
        let run = |hook: &dyn Fn(&RunningJob, Part, &str, &str)| {
            short_test_with(
                &fake_agent(),
                &copy,
                &dir.join("run"),
                &ctx,
                &Unattended::default(),
                &rows(),
                quick(),
                hook,
            )
        };
        // Nothing done: stopped by the time limit.
        let result = run(&|job, _, _, _| wait_text(job, "FAKE-AGENT ready"));
        assert!(!result.passed);
        assert!(result
            .reason
            .unwrap()
            .starts_with("It did not finish within 1 minutes"));
        // Done, but the wrong word.
        let result = run(&|job, _, file, _| {
            wait_text(job, "FAKE-AGENT ready");
            type_line(job, &format!("FILE {file} wrong"));
            wait_text(job, "FILE written");
            type_line(job, "SIGNAL done written");
        });
        assert!(result.reason.unwrap().contains("does not hold the word"));
        // An exit without a signal.
        let result = run(&|job, _, _, _| {
            wait_text(job, "FAKE-AGENT ready");
            type_line(job, "EXIT 1");
        });
        assert!(result
            .reason
            .unwrap()
            .contains("without saying it was done"));
        assert!(!copy.join("specs").exists());
        // No strength mapping: never started.
        let result = short_test_with(
            &fake_agent(),
            &copy,
            &dir.join("run"),
            &ctx,
            &Unattended::default(),
            &BTreeMap::new(),
            quick(),
            &|_, _, _, _| {},
        );
        assert!(result.reason.unwrap().contains("has no models"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_result_is_kept_with_the_version_and_repeated_when_it_changes() {
        let dir = temp_dir("record");
        let file = tests_file(&dir);
        let agent = fake_agent();
        let runs = std::cell::Cell::new(0);
        let test = || {
            runs.set(runs.get() + 1);
            TestResult {
                passed: true,
                reason: None,
                took: Duration::ZERO,
                ended_by: Some(Outcome::Done),
                reminded: false,
            }
        };
        let first = ensure_tested(&agent, &file, Some("1.0".into()), false, test);
        assert!(first.passed);
        assert_eq!(
            load_record(&file, "fake").unwrap().version.as_deref(),
            Some("1.0")
        );
        // Same version: kept, not run again.
        ensure_tested(&agent, &file, Some("1.0".into()), false, test);
        assert_eq!(runs.get(), 1);
        // A new version, or the person asking: run again.
        ensure_tested(&agent, &file, Some("1.1".into()), false, test);
        ensure_tested(&agent, &file, Some("1.1".into()), true, test);
        assert_eq!(runs.get(), 3);
        // Another agent's record sits beside it.
        save_record(&file, "other", &first).unwrap();
        assert!(load_record(&file, "fake").is_some());
        assert!(needs_test(None, None, false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_version_comes_from_the_agent() {
        // The fake agent prints its banner on --version too: the first line.
        let version = agent_version(&fake_agent());
        assert_eq!(version.as_deref(), Some("FAKE-AGENT ready"));
    }

    #[test]
    fn the_label_comes_from_the_entry() {
        let tried = Unattended {
            tried_on_whole_runs: Some(true),
            ..Unattended::default()
        };
        assert_eq!(whole_runs_label(&tried), "Tried on whole runs");
        assert_eq!(
            whole_runs_label(&Unattended::default()),
            "Not tried on whole runs yet"
        );
    }

    /// Task 2.16, run by hand with the person's yes: the short test ten times
    /// with a real agent. `XSI_TRIAL_AGENT` names it (`claude`, or one of the
    /// person's own), `XSI_TRIAL_FOLDER` a git working copy to run in.
    /// `cargo test -p plan2code-xsi real_agent_trial -- --ignored --nocapture`
    #[test]
    #[ignore = "starts a real agent ten times; run by hand with the person's yes"]
    fn real_agent_trial() {
        let id = std::env::var("XSI_TRIAL_AGENT").expect("XSI_TRIAL_AGENT");
        let folder = PathBuf::from(std::env::var("XSI_TRIAL_FOLDER").expect("XSI_TRIAL_FOLDER"));
        let agent = plan2code_app_lib::agents::find_agent(&id).expect("a known agent");
        let dir = temp_dir("trial");
        let ctx = context(&dir.join("home"), "trial");
        let mut by_signal = 0;
        for round in 1..=10 {
            let result = short_test(&agent, &folder, &dir.join(format!("run-{round}")), &ctx);
            if result.ended_by == Some(Outcome::Done) {
                by_signal += 1;
            }
            println!(
                "trial {round}: passed={} took={}s reminded={} ended_by={:?} reason={:?}",
                result.passed,
                result.took.as_secs(),
                result.reminded,
                result.ended_by,
                result.reason
            );
        }
        println!(
            "ended by the done signal: {by_signal} of 10 (screens in {})",
            dir.display()
        );
    }
}
