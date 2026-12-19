//! Starts one agent for one step of a run, in a hidden terminal, and hears
//! back from it. The agent is started from its list entry as a custom agent
//! the app's `AgentManager` runs: its own command and arguments, its bypass and
//! model arguments, then whatever its `unattended` part offers for running
//! with nobody there. A read-only start of an agent that has read-only
//! arguments leaves the bypass arguments out: those arguments say everything.
//! Nothing here names an agent: every difference is read from the entry, and
//! each missing piece has a plain fallback.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once, Weak};
use std::thread;
use std::time::Duration;

use chrono::{
    DateTime, Datelike, Duration as Days, Local, NaiveDate, NaiveTime, TimeZone, Weekday,
};
use plan2code_app_lib::agent_manager::{AgentEvent, AgentManager, AgentState};
use plan2code_app_lib::agents::{self, Agent, CustomAgent, PermissionMode};
use plan2code_app_lib::loop_driver;
use plan2code_app_lib::models::StrengthRow;

use crate::agent_entry::{unattended_for, Limit, Unattended};
use crate::door::{Door, RunKeys, Signal};
use crate::safe_env;
use crate::screen::{match_form, Reply, Screen};
use crate::usage;

/// Quiet this long with no signal: type one reminder.
pub const REMIND_AFTER: Duration = Duration::from_secs(5 * 60);
/// Quiet this long with no signal: the step counts as silent.
pub const SILENT_AFTER: Duration = Duration::from_secs(20 * 60);
/// How often the runner looks at the agent.
const POLL: Duration = Duration::from_millis(200);
/// The terminal size agents are started at.
const COLS: u16 = 140;
const ROWS: u16 = 45;

/// The line put before a read-only step's prompt when the agent has no
/// read-only way to start.
pub const READ_ONLY_NOTE: &str = "Only read in this step: do not create, change, move or delete any file, and do not run any command that does. XSI puts back anything that changes.";

/// One step's agent: which agent, how strong, what to do and where.
#[derive(Clone, Debug)]
pub struct AgentJob {
    pub agent: Agent,
    /// `thrifty`, `balanced` or `best`.
    pub strength: String,
    /// Replaces the strength's own effort when given.
    pub effort: Option<String>,
    pub prompt: String,
    /// Where the agent works: the project copy.
    pub folder: PathBuf,
    pub read_only: bool,
    /// Added last to the agent's environment.
    pub extra_env: Vec<(String, String)>,
    /// The run's own folder (`runs/<number>/`): screens and usage go there.
    pub run_dir: PathBuf,
    /// The step's name, for `screens/<step>.raw`.
    pub step: String,
}

/// How a step's agent ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// It said `done`; XSI ended it.
    Done,
    /// It said `failed`, with its reason; XSI ended it.
    Failed(String),
    /// It ended by itself without a signal.
    Crashed(String),
    /// It showed nothing for `SILENT_AFTER` and gave no signal.
    Silent,
    /// It showed one of its usage-limit messages; `until` is when the limit
    /// ends, when the message says so.
    AtLimit {
        message: String,
        until: Option<DateTime<Local>>,
    },
    /// Someone pressed Stop.
    Stopped,
}

/// The quiet times; tests make them short.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    pub remind_after: Duration,
    pub silent_after: Duration,
    pub poll: Duration,
}

impl Default for Timing {
    fn default() -> Timing {
        Timing {
            remind_after: REMIND_AFTER,
            silent_after: SILENT_AFTER,
            poll: POLL,
        }
    }
}

/// What a step reports back through: the door, the run's keys there and the
/// full path of `xsi.mjs`.
#[derive(Clone)]
pub struct RunContext {
    pub door: Arc<Door>,
    /// The run's id at the door.
    pub run: String,
    pub keys: RunKeys,
    pub tool: PathBuf,
}

/// The mark in an entry's `readOnlyArgs` that stands for the full path of
/// `xsi.mjs`, so a read-only start can allow that one command.
pub const TOOL_MARK: &str = "{tool}";

/// The script's path as agents are told it: with forward slashes.
fn tool_path(tool: &Path) -> String {
    tool.to_string_lossy().replace('\\', "/")
}

/// The exact command an agent runs to say it is done.
pub fn done_command(tool: &Path) -> String {
    format!("node \"{}\" done \"<short reason>\"", tool_path(tool))
}

/// The exact command an agent runs to say it could not finish.
pub fn failed_command(tool: &Path) -> String {
    format!("node \"{}\" failed \"<short reason>\"", tool_path(tool))
}

/// `part` with the script's path filled into its read-only arguments.
fn with_tool(part: &Unattended, tool: &Path) -> Unattended {
    let mut part = part.clone();
    if let Some(args) = part.read_only_args.as_mut() {
        let path = tool_path(tool);
        for arg in args.iter_mut() {
            *arg = arg.replace(TOOL_MARK, &path);
        }
    }
    part
}

/// Take the variables of the session XSI was started from (`PLAN2CODE_...`,
/// `CLAUDE...`) out of this program's environment, once, so no agent it starts
/// inherits them. Variables XSI sets for an agent are added per start after this.
pub fn scrub_inherited_env() {
    static SCRUB: Once = Once::new();
    SCRUB.call_once(|| {
        for (key, _) in std::env::vars_os() {
            let name = key.to_string_lossy();
            if inherited_session_variable(&name) {
                std::env::remove_var(&key);
            }
        }
    });
}

/// The person's own settings among the `CLAUDE...` names, documented for
/// signing in (a cloud route, its gateway skips and client certificates) and
/// finding a shell: kept, since removing them leaves the agent signed out or
/// without its shell. Every other `CLAUDE...` name marks the session XSI was
/// started from.
pub const KEPT_PERSON_SETTINGS: [&str; 12] = [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_GIT_BASH_PATH",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
    "CLAUDE_CODE_CLIENT_CERT",
    "CLAUDE_CODE_CLIENT_KEY",
    "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
];

/// Whether a variable belongs to the session XSI was started from.
pub fn inherited_session_variable(name: &str) -> bool {
    name.starts_with("PLAN2CODE_")
        || (name.starts_with("CLAUDE") && !KEPT_PERSON_SETTINGS.contains(&name))
}

/// The model and effort `strength` maps to in `rows`, with the job's effort
/// in place of the row's when given. An effort counts only for an agent that
/// takes one.
pub fn model_for(
    agent: &Agent,
    rows: &BTreeMap<String, StrengthRow>,
    strength: &str,
    effort: Option<&str>,
) -> Result<(String, Option<String>), String> {
    let row = rows.get(strength).ok_or_else(|| {
        format!(
            "{} has no model for the {strength} strength, so XSI cannot start it.",
            agent.label()
        )
    })?;
    let effort = effort
        .map(str::to_string)
        .or_else(|| row.effort.clone())
        .filter(|e| !e.is_empty() && agent.has_effort());
    Ok((row.model.clone(), effort))
}

/// The custom agent the manager starts for `agent`: its own command and
/// arguments, bypass and model arguments, then the effort words baked in, then
/// `noServicesArgs`, `readOnlyArgs` for a read-only job, trust `skipArgs` and
/// `usage_args`. They go right after the agent's last `{bypass}` or `{model}`
/// argument (before a `--` that ends its options and the prompt), else before
/// its `{prompt}`, else at the end.
pub fn custom_for(
    agent: &Agent,
    part: &Unattended,
    read_only: bool,
    effort: Option<&str>,
    usage_args: &[String],
) -> CustomAgent {
    let (id, name, command, args, prompt, bypass_args, model_args) = match agent {
        Agent::Builtin(entry) => (
            entry.id.clone(),
            entry.name.clone(),
            agent
                .installed_at()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| entry.command.clone()),
            entry.args.clone(),
            entry.prompt.clone(),
            entry.bypass_args.clone(),
            entry.model_args.clone(),
        ),
        Agent::Custom(custom) => (
            custom.id.clone(),
            custom.name.clone(),
            custom.command.clone(),
            custom.args.clone(),
            custom.prompt.clone(),
            custom.bypass_args.clone(),
            custom.model_args.clone(),
        ),
    };
    let mut extra: Vec<String> = match (agent, effort) {
        (Agent::Builtin(entry), Some(effort)) if agent.has_effort() => {
            agents::effort_args(&entry.id, effort)
        }
        _ => Vec::new(),
    };
    extra.extend(part.no_services_args.iter().flatten().cloned());
    if read_only {
        extra.extend(part.read_only_args.iter().flatten().cloned());
    }
    extra.extend(
        part.trust
            .as_ref()
            .and_then(|t| t.skip_args.as_ref())
            .into_iter()
            .flatten()
            .cloned(),
    );
    extra.extend(usage_args.iter().cloned());

    let at = args
        .iter()
        .rposition(|a| a == "{bypass}" || a == "{model}")
        .map(|i| i + 1)
        .or_else(|| args.iter().position(|a| a.contains("{prompt}")))
        .unwrap_or(args.len());
    let mut args = args;
    args.splice(at..at, extra);
    CustomAgent {
        id,
        name,
        command,
        args,
        prompt,
        bypass_args,
        model_args,
        models: Vec::new(),
    }
}

/* ----------------------------------------------------------- read-only guard */

fn git_in(folder: &Path, index: Option<&Path>, args: &[&str]) -> Result<String, String> {
    let mut options = crate::git::Options::default();
    if let Some(index) = index {
        options = options.with_index(index);
    }
    match crate::git::git_with(folder, args, &options) {
        Ok(out) => Ok(String::from_utf8_lossy(&out.stdout).trim().to_string()),
        Err(error @ crate::git::GitError::Failed { .. }) => {
            Err(format!("git {} failed: {}", args.join(" "), error.stderr()))
        }
        Err(error) => Err(error.to_string()),
    }
}

/// The folder's state before a read-only step: everything is put back
/// afterward. It is recorded for every read-only step, since an agent's
/// read-only arguments may not hold (a new version, an older agent list).
pub struct ReadOnlyGuard {
    folder: PathBuf,
    head: Option<String>,
    /// The branch HEAD names (`refs/heads/...`), when it names one.
    branch: Option<String>,
    index_tree: String,
    /// Tracked and untracked files, and the ignored ones under `specs/`.
    files_tree: String,
    status: String,
}

/// A temporary tree of the folder's files, written through an index of its own
/// so the folder's index is never touched. The index starts as a copy of the
/// folder's, so git hashes only the files that changed.
pub fn files_tree(folder: &Path) -> Result<String, String> {
    let index = std::env::temp_dir().join(format!(
        "xsi-guard-{}-{}.index",
        std::process::id(),
        crate::door::random_key()
    ));
    if let Ok(own) = git_in(folder, None, &["rev-parse", "--git-path", "index"]) {
        let own = folder.join(own);
        if own.is_file() {
            let _ = std::fs::copy(&own, &index);
        }
    }
    let result = (|| {
        clear_hidden_bits(folder, &index)?;
        git_in(folder, Some(&index), &["add", "-A", "--", "."])?;
        if folder.join("specs").is_dir() {
            git_in(folder, Some(&index), &["add", "-A", "-f", "--", "specs"])?;
        }
        git_in(folder, Some(&index), &["write-tree"])
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// In the temporary `index` only, clear the assume-unchanged and skip-worktree
/// bits copied from the folder's own index: `git add -A` never looks at a file
/// that carries either, so an edit to one would go unseen and stay.
fn clear_hidden_bits(folder: &Path, index: &Path) -> Result<(), String> {
    let listed = git_in(folder, Some(index), &["ls-files", "-v", "-z"])?;
    let (mut assumed, mut skipped) = (Vec::new(), Vec::new());
    for entry in listed.split('\0') {
        let Some((tag, path)) = entry.split_once(' ') else {
            continue;
        };
        // A lower-case tag is assume-unchanged; `S` (or `s`) is skip-worktree.
        if tag.chars().any(|c| c.is_ascii_lowercase()) {
            assumed.push(path);
        }
        if tag.eq_ignore_ascii_case("s") {
            skipped.push(path);
        }
    }
    // One flag per call: `update-index` acts on only one of the two at once.
    for (flag, paths) in [
        ("--no-assume-unchanged", assumed),
        ("--no-skip-worktree", skipped),
    ] {
        if !paths.is_empty() {
            unmark(folder, index, flag, &paths)?;
        }
    }
    Ok(())
}

/// `git update-index <flag>` for `paths` in `index`, the paths sent on stdin.
fn unmark(folder: &Path, index: &Path, flag: &str, paths: &[&str]) -> Result<(), String> {
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(path.as_bytes());
        input.push(0);
    }
    let options = crate::git::Options::default()
        .with_index(index)
        .with_stdin(input);
    crate::git::git_with(folder, &["update-index", flag, "-z", "--stdin"], &options)
        .map(|_| ())
        .map_err(|error| format!("git update-index {flag} failed: {error}"))
}

/// Record `folder`'s state before a read-only step.
pub fn read_only_guard(folder: &Path) -> Result<ReadOnlyGuard, String> {
    Ok(ReadOnlyGuard {
        folder: folder.to_path_buf(),
        head: git_in(folder, None, &["rev-parse", "--verify", "-q", "HEAD"]).ok(),
        branch: git_in(folder, None, &["symbolic-ref", "-q", "HEAD"]).ok(),
        index_tree: git_in(folder, None, &["write-tree"])?,
        files_tree: files_tree(folder)?,
        status: git_in(
            folder,
            None,
            &["status", "--porcelain", "--untracked-files=all"],
        )?,
    })
}

impl ReadOnlyGuard {
    /// Compare the folder with its recorded state and put back every file that
    /// changed (and the index and branch, if they moved). The files put back.
    pub fn restore(&self) -> Result<Vec<String>, String> {
        let folder = &self.folder;
        let mut put_back = Vec::new();
        let now = files_tree(folder)?;
        if now != self.files_tree {
            let diff = git_in(
                folder,
                None,
                &[
                    "diff-tree",
                    "-r",
                    "--no-renames",
                    "--name-status",
                    "-z",
                    &self.files_tree,
                    &now,
                ],
            )?;
            let mut parts = diff.split('\0').filter(|p| !p.is_empty());
            while let (Some(status), Some(path)) = (parts.next(), parts.next()) {
                let target = folder.join(path);
                if status.starts_with('A') {
                    std::fs::remove_file(&target).map_err(|e| format!("{path}: {e}"))?;
                } else {
                    // With the folder's own filters and line endings, as the
                    // file was on disk, not as git stores it.
                    let blob = crate::git::git(
                        folder,
                        &[
                            "cat-file",
                            "--filters",
                            &format!("{}:{path}", self.files_tree),
                        ],
                    )
                    .map_err(|_| format!("{path} could not be read back"))?;
                    if let Some(dir) = target.parent() {
                        let _ = std::fs::create_dir_all(dir);
                    }
                    std::fs::write(&target, blob.stdout).map_err(|e| format!("{path}: {e}"))?;
                }
                put_back.push(path.to_string());
            }
        }
        let branch = git_in(folder, None, &["symbolic-ref", "-q", "HEAD"]).ok();
        if branch != self.branch {
            match &self.branch {
                Some(old) => {
                    git_in(folder, None, &["symbolic-ref", "HEAD", old])?;
                }
                None => {
                    if let Some(old) = &self.head {
                        git_in(folder, None, &["update-ref", "--no-deref", "HEAD", old])?;
                    }
                }
            }
        }
        let head = git_in(folder, None, &["rev-parse", "--verify", "-q", "HEAD"]).ok();
        if head != self.head {
            if let Some(old) = &self.head {
                git_in(folder, None, &["update-ref", "HEAD", old])?;
            }
        }
        if git_in(folder, None, &["write-tree"]).ok().as_deref() != Some(&self.index_tree) {
            git_in(folder, None, &["read-tree", &self.index_tree])?;
        }
        let status = git_in(
            folder,
            None,
            &["status", "--porcelain", "--untracked-files=all"],
        )?;
        if status != self.status {
            return Err(format!(
                "the folder still differs after putting back {} file(s)",
                put_back.len()
            ));
        }
        Ok(put_back)
    }
}

/* ------------------------------------------------------------- usage limits */

fn weekday(word: &str) -> Option<Weekday> {
    Some(match word.get(..3)? {
        "mon" => Weekday::Mon,
        "tue" => Weekday::Tue,
        "wed" => Weekday::Wed,
        "thu" => Weekday::Thu,
        "fri" => Weekday::Fri,
        "sat" => Weekday::Sat,
        "sun" => Weekday::Sun,
        _ => return None,
    })
}

fn month(word: &str) -> Option<u32> {
    let names = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    names
        .iter()
        .position(|m| word.get(..3) == Some(*m))
        .map(|i| i as u32 + 1)
}

/// `3:45pm`, `3:45 pm`, `12:00am`, `3pm`, `15:45`: the clock time in `words`,
/// starting at `at`. Returns it and how many words it took.
fn clock(words: &[&str], at: usize) -> Option<(NaiveTime, usize)> {
    let word = words.get(at)?;
    let (body, mut suffix) = if let Some(b) = word.strip_suffix("am") {
        (b, Some(false))
    } else if let Some(b) = word.strip_suffix("pm") {
        (b, Some(true))
    } else {
        (*word, None)
    };
    let mut took = 1;
    if suffix.is_none() {
        match words.get(at + 1).copied() {
            Some("am") => (suffix, took) = (Some(false), 2),
            Some("pm") => (suffix, took) = (Some(true), 2),
            _ => {}
        }
    }
    let (hour, minute) = match body.split_once(':') {
        Some((h, m)) => (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?),
        None if suffix.is_some() => (body.parse::<u32>().ok()?, 0),
        None => return None,
    };
    let hour = match suffix {
        Some(pm) if (1..=12).contains(&hour) => hour % 12 + if pm { 12 } else { 0 },
        Some(_) => return None,
        None => hour,
    };
    NaiveTime::from_hms_opt(hour, minute, 0).map(|t| (t, took))
}

fn local(date: NaiveDate, time: NaiveTime) -> Option<DateTime<Local>> {
    Local.from_local_datetime(&date.and_time(time)).earliest()
}

/// When a limit ends, from the text after the message's `{time}` mark: a clock
/// time with no zone is local time and the next moment it occurs; a weekday or
/// a date is read as given. "next month" and anything unreadable give none.
pub fn reset_time(text: &str, now: DateTime<Local>) -> Option<DateTime<Local>> {
    let text = text.to_lowercase();
    let text = text.split('(').next().unwrap_or("");
    if text.contains("next month") || text.contains("later") {
        return None;
    }
    let words: Vec<&str> = text
        .split(|c: char| c.is_whitespace() || c == ',')
        .map(|w| w.trim_end_matches('.'))
        .filter(|w| !w.is_empty())
        .collect();
    let mut time = None;
    let mut day = None;
    let mut month_at = None;
    let mut year = None;
    let mut numbers = Vec::new();
    let mut at = 0;
    while at < words.len() {
        if time.is_none() {
            if let Some((t, took)) = clock(&words, at) {
                time = Some(t);
                at += took;
                continue;
            }
        }
        let word = words[at];
        if let Some(d) = weekday(word).filter(|_| month(word).is_none()) {
            day = Some(d);
        } else if let Some(m) = month(word) {
            month_at = Some(m);
        } else {
            let digits = word.trim_end_matches(|c: char| c.is_ascii_alphabetic());
            if let Ok(n) = digits.parse::<i32>() {
                if n > 31 {
                    year = Some(n);
                } else {
                    numbers.push(n as u32);
                }
            }
        }
        at += 1;
    }
    let today = now.date_naive();
    if let Some(month) = month_at {
        let date = NaiveDate::from_ymd_opt(year.unwrap_or(now.year()), month, *numbers.first()?)?;
        return local(date, time.unwrap_or(NaiveTime::MIN));
    }
    let time = time?;
    if let Some(day) = day {
        let ahead = (day.num_days_from_monday() + 7 - today.weekday().num_days_from_monday()) % 7;
        let mut date = today + Days::days(ahead.into());
        if ahead == 0 && local(date, time)? <= now {
            date += Days::days(7);
        }
        return local(date, time);
    }
    let at_today = local(today, time)?;
    if at_today > now {
        Some(at_today)
    } else {
        local(today + Days::days(1), time)
    }
}

/// The usage-limit message the screen shows, if any, and when the limit ends:
/// `plain` is the screen's plain tail, `spaced` its tail with gaps kept.
pub fn limit_seen(
    limit: &Limit,
    plain: &str,
    spaced: &str,
    now: DateTime<Local>,
) -> Option<(String, Option<DateTime<Local>>)> {
    let message = limit
        .messages
        .iter()
        .flatten()
        .filter(|m| !m.trim().is_empty())
        .filter_map(|m| plain.rfind(&match_form(m)).map(|at| (at, m)))
        .max_by_key(|(at, _)| *at)
        .map(|(_, m)| m.clone())?;
    let until = limit.reset_pattern.as_deref().and_then(|pattern| {
        let (before, after) = pattern.split_once("{time}")?;
        let lower = spaced.to_ascii_lowercase();
        let before = before.to_ascii_lowercase();
        let start = lower.rfind(&before)? + before.len();
        let rest = &spaced[start..];
        let end = [after.trim(), "\u{b7}", "\n"]
            .iter()
            .filter(|stop| !stop.is_empty())
            .filter_map(|stop| rest.find(*stop))
            .min()
            .unwrap_or(rest.len());
        reset_time(&rest[..end], now)
    });
    Some((message, until))
}

/* ------------------------------------------------------------- the runner */

/// One started agent.
pub struct RunningJob {
    manager: Arc<AgentManager>,
    screen: Arc<Screen>,
    ctx: RunContext,
    limit: Option<Limit>,
    guard: Option<ReadOnlyGuard>,
    stop: Arc<AtomicBool>,
    reminded: AtomicBool,
    put_back: Mutex<Result<Vec<String>, String>>,
    /// The reason the agent gave with `done`.
    said: Mutex<Option<String>>,
}

impl RunningJob {
    /// The reason the agent gave with `done`, once it said it. A read-only
    /// helper (the challenger) answers through it.
    pub fn done_reason(&self) -> Option<String> {
        self.said.lock().ok().and_then(|s| s.clone())
    }

    /// What the agent shows, for the window.
    pub fn screen(&self) -> &Arc<Screen> {
        &self.screen
    }

    /// Ask the step to stop; `wait_for` then ends it and returns `Stopped`.
    pub fn stop_handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.stop)
    }

    /// Type into the agent (tests, and the trust answer).
    pub fn input(&self, bytes: &[u8]) {
        let _ = self.manager.input(bytes);
    }

    /// Whether `wait_for` typed its reminder.
    pub fn was_reminded(&self) -> bool {
        self.reminded.load(Ordering::SeqCst)
    }

    /// Whether the agent's process is still running.
    pub fn is_running(&self) -> bool {
        self.manager.is_active()
    }

    /// The agent's process id (its process group's on macOS and Linux).
    pub fn process_id(&self) -> Option<u32> {
        self.manager.process_id()
    }

    /// For a read-only step: the files the guard put back, or why they could
    /// not be. Empty until `wait_for` returns.
    pub fn put_back(&self) -> Result<Vec<String>, String> {
        self.put_back
            .lock()
            .map(|p| p.clone())
            .unwrap_or_else(|_| Ok(Vec::new()))
    }
}

/* ---------------------------------------------- an agent left over */

/// `agent.json` in a run's folder: the process group of the agent going, so
/// a copy of XSI started after a crash can end what is left of it. On
/// Windows the agents die with XSI, and nothing is written.
const PROCESS_FILE: &str = "agent.json";

/// When a process started, as `ps` says it: with the id, it tells a left-over
/// agent from a process that got the same id later.
#[cfg(unix)]
fn started_at(pid: u32) -> Option<String> {
    let out = std::process::Command::new("ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !text.is_empty()).then_some(text)
}

/// Note the agent's process group in `run_dir`.
pub fn note_process(run_dir: &Path, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        let started = started_at(pid).unwrap_or_default();
        let _ = std::fs::create_dir_all(run_dir);
        let _ = std::fs::write(
            run_dir.join(PROCESS_FILE),
            serde_json::json!({ "pid": pid, "started": started }).to_string(),
        );
    }
    #[cfg(not(unix))]
    let _ = (run_dir, pid);
}

/// The agent ended: nothing is left over.
pub fn forget_process(run_dir: &Path) {
    let _ = std::fs::remove_file(run_dir.join(PROCESS_FILE));
}

/// End what is left of the agent `run_dir` notes, when it is still the same
/// process group: hang up, then kill what remains. Returns what was done, in
/// words, when anything was.
pub fn end_left_over(run_dir: &Path) -> Option<String> {
    let file = run_dir.join(PROCESS_FILE);
    let text = std::fs::read_to_string(&file).ok()?;
    let _ = std::fs::remove_file(&file);
    #[cfg(unix)]
    {
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        let pid = u32::try_from(value.get("pid")?.as_u64()?).ok()?;
        let saved = value.get("started")?.as_str()?.to_string();
        // Only the very process that was noted: an id given to something
        // else since is never signalled.
        if saved.is_empty() || started_at(pid).as_deref() != Some(saved.as_str()) {
            return None;
        }
        let group = -(pid as i32);
        // SAFETY: plain signals to the noted agent's own process group.
        unsafe { libc::kill(group, libc::SIGHUP) };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while unsafe { libc::kill(group, 0) } == 0 {
            if std::time::Instant::now() >= deadline {
                unsafe { libc::kill(group, libc::SIGKILL) };
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        Some(format!(
            "An agent left over from before (process group {pid}) was ended."
        ))
    }
    #[cfg(not(unix))]
    {
        let _ = text;
        None
    }
}

/// Start `job`'s agent, from its own list entry and strength mapping.
pub fn start(job: &AgentJob, ctx: &RunContext) -> Result<RunningJob, String> {
    let part = unattended_for(&job.agent);
    let rows = loop_driver::strength_rows_for(&job.agent);
    start_with(job, ctx, &part, &rows)
}

/// `start` with the `unattended` part and the strength rows given.
pub fn start_with(
    job: &AgentJob,
    ctx: &RunContext,
    part: &Unattended,
    rows: &BTreeMap<String, StrengthRow>,
) -> Result<RunningJob, String> {
    scrub_inherited_env();
    let part = &with_tool(part, &ctx.tool);
    let (model, effort) = model_for(&job.agent, rows, &job.strength, job.effort.as_deref())?;
    let usage_args = usage::start_args(part.usage.as_ref(), &ctx.tool, &job.run_dir, &job.step);
    let read_only_args = part.has_read_only_args();
    let custom = custom_for(
        &job.agent,
        part,
        job.read_only,
        effort.as_deref(),
        &usage_args,
    );
    // The guard watches every read-only step, with or without read-only
    // arguments; only an agent without them is also told to only read.
    let guard = if job.read_only {
        Some(read_only_guard(&job.folder)?)
    } else {
        None
    };
    let prompt = if job.read_only && !read_only_args {
        format!("{READ_ONLY_NOTE}\n\n{}", job.prompt)
    } else {
        job.prompt.clone()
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
    let raw = job
        .run_dir
        .join("screens")
        .join(format!("{}.raw", job.step));
    let screen = Screen::new(Some(raw), part.trust.as_ref(), reply);
    let sink = {
        let screen = Arc::clone(&screen);
        Arc::new(move |event: AgentEvent| {
            if let AgentEvent::Output(bytes) = event {
                screen.feed(&bytes);
            }
        })
    };
    let manager = Arc::new(AgentManager::new(job.folder.clone(), sink));
    if let Ok(mut slot) = manager_slot.lock() {
        *slot = Some(Arc::downgrade(&manager));
    }

    let mut env = safe_env::safe_env(&job.folder)?;
    env.push(("XSI_DOOR".to_string(), ctx.door.url()));
    env.push(("XSI_KEY".to_string(), ctx.keys.agent.clone()));
    env.push((
        "XSI_TOOL".to_string(),
        ctx.tool.to_string_lossy().into_owned(),
    ));
    env.extend(job.extra_env.iter().cloned());
    manager.set_env(env);
    let _ = manager.resize(COLS, ROWS);
    // A signal left from an earlier step must not end this one.
    let _ = ctx.door.take_signal(&ctx.run);
    screen.new_start();
    // A read-only start says everything itself: with the bypass arguments
    // beside them, an agent's read-only arguments may count for nothing.
    let mode = if job.read_only && read_only_args {
        PermissionMode::Checked
    } else {
        PermissionMode::Bypass
    };
    manager.start_transient(Agent::Custom(custom), Some(model), None, mode, prompt)?;
    Ok(RunningJob {
        manager,
        screen,
        ctx: ctx.clone(),
        limit: part.limit.clone(),
        guard,
        stop: Arc::new(AtomicBool::new(false)),
        reminded: AtomicBool::new(false),
        put_back: Mutex::new(Ok(Vec::new())),
        said: Mutex::new(None),
    })
}

fn reminder(tool: &Path) -> String {
    format!(
        "XSI here: if this step is finished, run {}. If it cannot be finished, run the same with failed instead of done.",
        done_command(tool)
    )
}

impl RunningJob {
    fn limit_now(&self) -> Option<Outcome> {
        let limit = self.limit.as_ref()?;
        limit_seen(
            limit,
            &self.screen.plain_tail(),
            &self.screen.spaced_tail(),
            Local::now(),
        )
        .map(|(message, until)| Outcome::AtLimit { message, until })
    }

    /// The outcome a signal stands for; a `done` reason is kept.
    fn heard(&self, signal: Signal) -> Outcome {
        match signal {
            Signal::Done(reason) => {
                if let Ok(mut said) = self.said.lock() {
                    *said = Some(reason);
                }
                Outcome::Done
            }
            Signal::Failed(reason) => Outcome::Failed(reason),
        }
    }

    fn end(&self, outcome: Outcome) -> Outcome {
        self.manager.stop();
        if let Some(guard) = &self.guard {
            if let Ok(mut slot) = self.put_back.lock() {
                *slot = guard.restore();
            }
        }
        outcome
    }
}

/// Wait until `job`'s agent signals, ends, falls silent, reaches its usage
/// limit or is stopped. `done` and `failed` end the agent, which counts as the
/// agent exiting. Any output resets the quiet clock; after `remind_after` of
/// quiet one reminder naming the exact `done` command is typed; after
/// `silent_after` the step is `Silent`. A usage-limit message is looked for
/// before silence counts and at every exit, so it is never taken for either.
pub fn wait_for(job: &RunningJob, timing: &Timing) -> Outcome {
    let mut reminded = false;
    loop {
        if job.stop.load(Ordering::SeqCst) {
            return job.end(Outcome::Stopped);
        }
        if let Some(signal) = job.ctx.door.take_signal(&job.ctx.run) {
            return job.end(job.heard(signal));
        }
        match job.manager.snapshot().state {
            AgentState::Running => {}
            ended => {
                // A signal sent just before the agent quit still counts.
                thread::sleep(timing.poll);
                if let Some(signal) = job.ctx.door.take_signal(&job.ctx.run) {
                    return job.end(job.heard(signal));
                }
                if let Some(at_limit) = job.limit_now() {
                    return job.end(at_limit);
                }
                let reason = match ended {
                    AgentState::Ended { reason } => {
                        format!("The agent {reason} without saying it was done.")
                    }
                    _ => "The agent was not running.".to_string(),
                };
                return job.end(Outcome::Crashed(reason));
            }
        }
        let quiet = job.screen.quiet_for();
        if quiet >= timing.silent_after {
            return job.end(job.limit_now().unwrap_or(Outcome::Silent));
        }
        if quiet >= timing.remind_after && !reminded {
            if let Some(at_limit) = job.limit_now() {
                return job.end(at_limit);
            }
            reminded = true;
            job.reminded.store(true, Ordering::SeqCst);
            job.input(reminder(&job.ctx.tool).as_bytes());
            thread::sleep(Duration::from_millis(300));
            job.input(b"\r");
        }
        thread::sleep(timing.poll);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_entry::Trust;
    use plan2code_app_lib::agents::AgentEntry;

    fn entry(id: &str, args: &[&str]) -> AgentEntry {
        AgentEntry {
            id: id.into(),
            name: id.into(),
            kind: "builtin".into(),
            command: format!("{id}-not-installed-anywhere"),
            prompt: "/plan2code".into(),
            args: args.iter().map(|a| a.to_string()).collect(),
            bypass_args: vec!["--yolo".into()],
            helpers: false,
            model_args: vec!["--model".into(), "{model}".into()],
            install_url: None,
            install: Default::default(),
            install_dirs: Default::default(),
            note: None,
        }
    }

    fn full_part() -> Unattended {
        Unattended {
            no_services_args: Some(vec!["--no-services".into()]),
            read_only_args: Some(vec!["--read-only".into()]),
            trust: Some(Trust {
                skip_args: Some(vec!["--trusted".into()]),
                sees: None,
                keys: None,
            }),
            ..Unattended::default()
        }
    }

    fn line(custom: &CustomAgent, model: &str) -> Vec<String> {
        agents::build_custom_args(custom, Some("PROMPT"), Some(model), true)
    }

    #[test]
    fn the_extra_arguments_follow_bypass_and_model() {
        let agent = Agent::Builtin(entry("claude", &["{prompt}", "{bypass}", "{model}"]));
        let custom = custom_for(
            &agent,
            &full_part(),
            true,
            Some("high"),
            &["--settings".into(), "s.json".into()],
        );
        assert_eq!(
            line(&custom, "m1"),
            [
                "PROMPT",
                "--yolo",
                "--model",
                "m1",
                "--effort",
                "high",
                "--no-services",
                "--read-only",
                "--trusted",
                "--settings",
                "s.json"
            ]
        );
        // Not read-only: no read-only arguments.
        let custom = custom_for(&agent, &full_part(), false, None, &[]);
        assert_eq!(
            line(&custom, "m1"),
            [
                "PROMPT",
                "--yolo",
                "--model",
                "m1",
                "--no-services",
                "--trusted"
            ]
        );
    }

    #[test]
    fn the_extra_arguments_stay_before_the_end_of_options() {
        let agent = Agent::Builtin(entry("devin", &["{bypass}", "{model}", "--", "{prompt}"]));
        let custom = custom_for(&agent, &full_part(), false, Some("high"), &[]);
        // Devin takes no effort of its own: none is baked in.
        assert_eq!(
            line(&custom, "m2"),
            [
                "--yolo",
                "--model",
                "m2",
                "--no-services",
                "--trusted",
                "--",
                "PROMPT"
            ]
        );
    }

    #[test]
    fn an_empty_part_starts_the_agent_as_the_app_would() {
        let agent = Agent::Builtin(entry("codex", &["{bypass}", "{model}", "{prompt}"]));
        let custom = custom_for(&agent, &Unattended::default(), true, Some("low"), &[]);
        assert_eq!(
            line(&custom, "m3"),
            [
                "--yolo",
                "--model",
                "m3",
                "-c",
                "model_reasoning_effort=low",
                "PROMPT"
            ]
        );
        // A person's own agent without placeholders: extras before the prompt.
        let mine = Agent::Custom(CustomAgent {
            id: "mine".into(),
            name: "Mine".into(),
            command: "mine".into(),
            args: vec!["run".into(), "{prompt}".into()],
            prompt: "go".into(),
            bypass_args: vec!["--auto".into()],
            model_args: vec![],
            models: vec![],
        });
        let custom = custom_for(&mine, &full_part(), false, Some("high"), &[]);
        assert_eq!(
            line(&custom, "x"),
            ["run", "--no-services", "--trusted", "PROMPT", "--auto"]
        );
    }

    #[test]
    fn the_strength_gives_model_and_effort() {
        let agent = Agent::Builtin(entry("claude", &[]));
        let mut rows = BTreeMap::new();
        rows.insert(
            "best".to_string(),
            StrengthRow {
                model: "big".into(),
                effort: Some("high".into()),
            },
        );
        assert_eq!(
            model_for(&agent, &rows, "best", None).unwrap(),
            ("big".to_string(), Some("high".to_string()))
        );
        assert_eq!(
            model_for(&agent, &rows, "best", Some("low")).unwrap().1,
            Some("low".to_string())
        );
        assert!(model_for(&agent, &rows, "thrifty", None)
            .unwrap_err()
            .contains("no model for the thrifty strength"));
        // An agent without effort never gets one.
        let devin = Agent::Builtin(entry("devin", &[]));
        assert_eq!(model_for(&devin, &rows, "best", None).unwrap().1, None);
    }

    #[test]
    fn session_variables_are_the_ones_scrubbed() {
        assert!(inherited_session_variable("PLAN2CODE_IN_APP"));
        assert!(inherited_session_variable("CLAUDECODE"));
        assert!(inherited_session_variable("CLAUDE_CODE_ENTRYPOINT"));
        assert!(inherited_session_variable("CLAUDE_CODE_SESSION_ID"));
        // The person's own sign-in and shell settings stay.
        for kept in KEPT_PERSON_SETTINGS {
            assert!(!inherited_session_variable(kept), "{kept}");
        }
        assert!(!inherited_session_variable("PATH"));
        assert!(!inherited_session_variable("XSI_KEY"));
    }

    fn at(text: &str) -> DateTime<Local> {
        Local
            .from_local_datetime(
                &chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap(),
            )
            .earliest()
            .unwrap()
    }

    #[test]
    fn reset_times_are_read_as_given() {
        // Thursday 2026-12-17, 14:00 local.
        let now = at("2026-12-17 14:00");
        assert_eq!(reset_time("3:45pm", now), Some(at("2026-12-17 15:45")));
        assert_eq!(reset_time("3:45 PM", now), Some(at("2026-12-17 15:45")));
        // Already past today: the next time it occurs.
        assert_eq!(reset_time("9:30am", now), Some(at("2026-12-18 09:30")));
        assert_eq!(reset_time("12:00am", now), Some(at("2026-12-18 00:00")));
        assert_eq!(reset_time("Mon 12:00am", now), Some(at("2026-12-21 00:00")));
        assert_eq!(reset_time("Thu 3pm", now), Some(at("2026-12-17 15:00")));
        assert_eq!(reset_time("Thu 1pm", now), Some(at("2026-12-24 13:00")));
        assert_eq!(
            reset_time("Dec 19th, 2026 3:45 PM", now),
            Some(at("2026-12-19 15:45"))
        );
        assert_eq!(
            reset_time("Jan 2nd, 2027 8:05 AM", now),
            Some(at("2027-01-02 08:05"))
        );
        assert_eq!(
            reset_time("3:45pm (Europe/Berlin)", now),
            Some(at("2026-12-17 15:45"))
        );
        assert_eq!(reset_time("next month", now), None);
        assert_eq!(reset_time("later", now), None);
        assert_eq!(reset_time("soon-ish", now), None);
        assert_eq!(reset_time("", now), None);
    }

    fn screen_with(text: &str) -> Arc<Screen> {
        let screen = Screen::new(None, None, Arc::new(|_: &[u8]| {}));
        screen.feed(text.as_bytes());
        screen
    }

    #[test]
    fn a_limit_message_and_its_end_time() {
        let now = at("2026-12-17 14:00");
        let limit = Limit {
            messages: Some(vec!["You've hit your session limit".into()]),
            reset_pattern: Some("resets {time}".into()),
        };
        let screen = screen_with(
            "working\r\nYou\u{2019}ve hit your\x1b[1Csession limit \u{b7} resets 3:45pm\r\n> ",
        );
        let (message, until) =
            limit_seen(&limit, &screen.plain_tail(), &screen.spaced_tail(), now).unwrap();
        assert_eq!(message, "You've hit your session limit");
        assert_eq!(until, Some(at("2026-12-17 15:45")));
        assert!(limit_seen(&limit, "nothingtosee", "nothing to see", now).is_none());

        let codex = Limit {
            messages: Some(vec!["You've hit your usage limit".into()]),
            reset_pattern: Some("try again at {time}.".into()),
        };
        let screen = screen_with("\u{25a0} You\u{2019}ve hit your usage limit. Upgrade to Pro, or try again at Dec 18th, 2026 9:05 AM.\r\n");
        let (_, until) =
            limit_seen(&codex, &screen.plain_tail(), &screen.spaced_tail(), now).unwrap();
        assert_eq!(until, Some(at("2026-12-18 09:05")));
        // A message with no time in it: known, with no end.
        let screen = screen_with("You\u{2019}ve hit your usage limit. Try again later.");
        let (_, until) =
            limit_seen(&codex, &screen.plain_tail(), &screen.spaced_tail(), now).unwrap();
        assert_eq!(until, None);
        // No pattern at all.
        let devin = Limit {
            messages: Some(vec!["Quota exhausted".into()]),
            reset_pattern: None,
        };
        let screen = screen_with("Quota exhausted. wait for your quota to reset.");
        assert_eq!(
            limit_seen(&devin, &screen.plain_tail(), &screen.spaced_tail(), now),
            Some(("Quota exhausted".to_string(), None))
        );
    }
}

/// Starts the fake agent through the runner: done, failed, crash, quiet,
/// limits, trust, the door's keys and a blocked push.
#[cfg(test)]
pub(crate) mod fake_agent_tests {
    use super::*;
    use crate::agent_entry::Trust;
    use crate::door::install_tool;
    use std::process::Command;
    use std::sync::MutexGuard;
    use std::time::Instant;

    /// Pseudo-terminals opened one at a time: macOS's openpty fails now and
    /// then when several open at once.
    static PTY_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn pty_lock() -> MutexGuard<'static, ()> {
        PTY_LOCK.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The fake agent program, built once.
    pub(crate) fn fake_agent_path() -> PathBuf {
        static BUILD: Once = Once::new();
        BUILD.call_once(|| {
            let status = Command::new(env!("CARGO"))
                .args(["build", "-p", "fake-agent"])
                .status()
                .expect("run cargo");
            assert!(status.success(), "could not build the fake agent");
        });
        let exe = std::env::current_exe().unwrap();
        let path = exe
            .parent()
            .and_then(|deps| deps.parent())
            .unwrap()
            .join(format!("fake-agent{}", std::env::consts::EXE_SUFFIX));
        assert!(path.exists(), "{} is missing", path.display());
        path
    }

    pub(crate) fn fake_agent() -> Agent {
        Agent::Custom(CustomAgent {
            id: "fake".into(),
            name: "Fake agent".into(),
            command: fake_agent_path().to_string_lossy().into_owned(),
            args: vec!["{model}".into(), "{prompt}".into()],
            prompt: String::new(),
            bypass_args: vec![],
            model_args: vec!["--model".into(), "{model}".into()],
            models: vec![],
        })
    }

    pub(crate) fn rows() -> BTreeMap<String, StrengthRow> {
        let mut rows = BTreeMap::new();
        rows.insert(
            "thrifty".to_string(),
            StrengthRow {
                model: "fake-model".into(),
                effort: None,
            },
        );
        rows
    }

    pub(crate) fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi-runner-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    pub(crate) fn context(home: &Path, run: &str) -> RunContext {
        let door = Door::start().unwrap();
        let keys = door.open_run(run);
        RunContext {
            door,
            run: run.to_string(),
            keys,
            tool: install_tool(home).unwrap(),
        }
    }

    pub(crate) fn job(agent: Agent, folder: &Path, run_dir: &Path, read_only: bool) -> AgentJob {
        AgentJob {
            agent,
            strength: "thrifty".into(),
            effort: None,
            prompt: "the step's prompt".into(),
            folder: folder.to_path_buf(),
            read_only,
            extra_env: vec![("XSI_TEST_EXTRA".into(), "yes".into())],
            run_dir: run_dir.to_path_buf(),
            step: "build".into(),
        }
    }

    fn short() -> Timing {
        Timing {
            remind_after: Duration::from_secs(2),
            silent_after: Duration::from_secs(5),
            poll: Duration::from_millis(50),
        }
    }

    /// Wait until the fake agent has printed `text`.
    pub(crate) fn wait_text(job: &RunningJob, text: &str) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !job.screen().spaced_tail().contains(text) {
            assert!(
                Instant::now() < deadline,
                "never saw {text:?} in:\n{}",
                job.screen().spaced_tail()
            );
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn say(job: &RunningJob, line: &str) {
        job.input(format!("{line}\r").as_bytes());
    }

    struct Setup {
        _pty: MutexGuard<'static, ()>,
        dir: PathBuf,
        ctx: RunContext,
    }

    impl Drop for Setup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn setup(tag: &str) -> Setup {
        let pty = pty_lock();
        let dir = temp_dir(tag);
        let ctx = context(&dir.join("home"), tag);
        std::fs::create_dir_all(dir.join("copy")).unwrap();
        Setup {
            _pty: pty,
            dir,
            ctx,
        }
    }

    fn begin(s: &Setup, part: &Unattended) -> RunningJob {
        let job = job(fake_agent(), &s.dir.join("copy"), &s.dir.join("run"), false);
        let running = start_with(&job, &s.ctx, part, &rows()).unwrap();
        wait_text(&running, "FAKE-AGENT ready");
        running
    }

    #[test]
    fn done_ends_the_agent() {
        let s = setup("done");
        let job = begin(&s, &Unattended::default());
        // The model went on its command line, and the variables arrived.
        wait_text(&job, "ARGS --model fake-model the step's prompt");
        say(&job, "ENV XSI_TEST_EXTRA");
        wait_text(&job, "ENV XSI_TEST_EXTRA=yes");
        say(&job, "ENV GIT_TERMINAL_PROMPT");
        wait_text(&job, "ENV GIT_TERMINAL_PROMPT=0");
        assert_eq!(job.done_reason(), None);
        say(&job, "SIGNAL done all built");
        assert_eq!(wait_for(&job, &short()), Outcome::Done);
        assert!(!job.is_running());
        // The reason it gave is kept, for a helper that answers through it.
        assert_eq!(job.done_reason().as_deref(), Some("all built"));
        // Everything it showed is in the run's screen file.
        let raw = std::fs::read_to_string(s.dir.join("run/screens/build.raw")).unwrap();
        assert!(raw.contains("FAKE-AGENT ready"));
    }

    #[test]
    fn failed_carries_its_reason() {
        let s = setup("failed");
        let job = begin(&s, &Unattended::default());
        say(&job, "SIGNAL failed the tests do not pass");
        assert_eq!(
            wait_for(&job, &short()),
            Outcome::Failed("the tests do not pass".into())
        );
    }

    #[test]
    fn an_exit_without_a_signal_is_a_crash() {
        let s = setup("crash");
        let job = begin(&s, &Unattended::default());
        say(&job, "EXIT 3");
        match wait_for(&job, &short()) {
            Outcome::Crashed(reason) => assert!(reason.contains("code 3"), "{reason}"),
            other => panic!("not a crash: {other:?}"),
        }
    }

    #[test]
    fn quiet_then_a_reminder_then_done() {
        let s = setup("remind");
        let job = begin(&s, &Unattended::default());
        let timing = Timing {
            remind_after: Duration::from_secs(1),
            silent_after: Duration::from_secs(20),
            poll: Duration::from_millis(50),
        };
        let waiter = {
            let screen = Arc::clone(job.screen());
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(30);
                while !screen.spaced_tail().contains("echo: XSI here") {
                    assert!(Instant::now() < deadline, "no reminder");
                    thread::sleep(Duration::from_millis(50));
                }
            })
        };
        let job = Arc::new(job);
        let outcome = {
            let job = Arc::clone(&job);
            thread::spawn(move || wait_for(&job, &timing))
        };
        waiter.join().unwrap();
        // The reminder names the exact command.
        let tail = job.screen().spaced_tail();
        assert!(tail.contains("xsi.mjs\" done"), "{tail}");
        say(&job, "SIGNAL done after the reminder");
        assert_eq!(outcome.join().unwrap(), Outcome::Done);
        assert!(job.was_reminded());
    }

    #[test]
    fn long_quiet_is_silent() {
        let s = setup("silent");
        let job = begin(&s, &Unattended::default());
        say(&job, "HANG");
        wait_text(&job, "HANGING");
        let started = Instant::now();
        assert_eq!(wait_for(&job, &short()), Outcome::Silent);
        assert!(started.elapsed() >= Duration::from_secs(4));
        assert!(!job.is_running());
    }

    #[test]
    fn a_limit_message_is_not_taken_for_silence() {
        let s = setup("limit");
        let part = Unattended {
            limit: Some(Limit {
                messages: Some(vec!["You've hit your session limit".into()]),
                reset_pattern: Some("resets {time}".into()),
            }),
            ..Unattended::default()
        };
        let job = begin(&s, &part);
        say(
            &job,
            "LIMIT You've hit your session limit \u{b7} resets 11:59pm",
        );
        wait_text(&job, "session limit");
        match wait_for(&job, &short()) {
            Outcome::AtLimit { message, until } => {
                assert_eq!(message, "You've hit your session limit");
                assert!(until.is_some());
            }
            other => panic!("not at the limit: {other:?}"),
        }
        // At an exit too.
        let job = begin(&s, &part);
        say(&job, "LIMIT You've hit your session limit");
        wait_text(&job, "session limit");
        say(&job, "EXIT 1");
        assert!(matches!(wait_for(&job, &short()), Outcome::AtLimit { .. }));
    }

    #[test]
    fn the_trust_question_is_answered_from_the_entry() {
        let s = setup("trust");
        let part = Unattended {
            trust: Some(Trust {
                skip_args: None,
                sees: Some(vec![
                    "Yes, I trust this folder".into(),
                    "Enter to confirm".into(),
                ]),
                keys: Some(vec!["y".into(), "enter".into()]),
            }),
            ..Unattended::default()
        };
        let job = begin(&s, &part);
        say(&job, "TRUST");
        wait_text(&job, "TRUSTED");
        say(&job, "SIGNAL done trusted");
        assert_eq!(wait_for(&job, &short()), Outcome::Done);
    }

    #[test]
    fn stop_ends_the_step() {
        let s = setup("stop");
        let job = begin(&s, &Unattended::default());
        job.stop_handle().store(true, Ordering::SeqCst);
        assert_eq!(wait_for(&job, &short()), Outcome::Stopped);
        assert!(!job.is_running());
    }

    #[test]
    fn a_wrong_key_at_the_door_is_refused_and_saves_nothing() {
        let s = setup("key");
        let job = begin(&s, &Unattended::default());
        // A second run's agent cannot speak for this one.
        let other = s.ctx.door.open_run("someone-else");
        let tool = s.ctx.tool.to_string_lossy().into_owned();
        let out = Command::new("node")
            .args([tool.as_str(), "done", "not mine"])
            .env("XSI_DOOR", s.ctx.door.url())
            .env("XSI_KEY", "wrong-key")
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(2));
        let out = Command::new("node")
            .args([tool.as_str(), "done", "not mine"])
            .env("XSI_DOOR", s.ctx.door.url())
            .env("XSI_KEY", &other.agent)
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(0));
        assert!(s.ctx.door.take_signal(&s.ctx.run).is_none());
        say(&job, "SIGNAL done mine");
        assert_eq!(wait_for(&job, &short()), Outcome::Done);
    }

    fn git(dir: &Path, args: &[&str]) -> std::process::Output {
        Command::new("git")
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
    }

    #[test]
    fn a_push_never_arrives() {
        let dir = temp_dir("push");
        for bare in ["server.git", "push-server.git"] {
            assert!(git(&dir, &["init", "-q", "--bare", bare]).status.success());
        }
        let copy = dir.join("copy");
        assert!(git(&dir, &["clone", "-q", "server.git", "copy"])
            .status
            .success());
        assert!(git(&copy, &["commit", "-q", "--allow-empty", "-m", "one"])
            .status
            .success());
        let safe_push = |copy: &Path, to: &str| {
            let env = safe_env::safe_env(copy).unwrap();
            let mut command = Command::new("git");
            command.arg("-C").arg(copy).args(["push", to, "HEAD:main"]);
            for (key, value) in env {
                command.env(key, value);
            }
            command.output().unwrap()
        };
        let push = |copy: &Path| safe_push(copy, "origin");
        let landed = |bare: &str| {
            git(&dir.join(bare), &["rev-parse", "--verify", "-q", "main"])
                .status
                .success()
        };
        // The ordinary address.
        assert!(!push(&copy).status.success());
        assert!(!landed("server.git"));
        let push_url = dir
            .join("push-server.git")
            .to_string_lossy()
            .replace('\\', "/");
        // Pushed by hand to the remote's whole address: still blocked.
        let origin = String::from_utf8_lossy(&git(&copy, &["config", "remote.origin.url"]).stdout)
            .trim()
            .to_string();
        let by_hand = safe_push(&copy, &origin);
        assert!(!by_hand.status.success());
        assert!(!landed("server.git"));
        // A person's own push rule, however short, beats the empty catch-all for
        // an address typed by hand that no remote lists (here origin without
        // `.git`, sent on to another server): the agent is not started at all.
        let own_rule = format!("url.{}.pushInsteadOf", push_url.trim_end_matches(".git"));
        let own_prefix = origin.trim_end_matches(".git").to_string();
        assert!(git(&copy, &["config", &own_rule, &own_prefix])
            .status
            .success());
        let refused = safe_env::safe_env(&copy).unwrap_err();
        assert!(
            refused.contains("Pushing cannot be switched off"),
            "{refused}"
        );
        assert!(git(&copy, &["config", "--unset", &own_rule])
            .status
            .success());
        // A separate push address.
        assert!(
            git(&copy, &["remote", "set-url", "--push", "origin", &push_url])
                .status
                .success()
        );
        assert!(!push(&copy).status.success());
        assert!(!landed("push-server.git"));
        // Without the variables the same push goes through: the test proves something.
        assert!(git(&copy, &["push", "-q", "origin", "HEAD:main"])
            .status
            .success());
        assert!(landed("push-server.git"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_guard_puts_back_what_a_read_only_step_changed() {
        let dir = temp_dir("guard");
        let copy = dir.join("copy");
        std::fs::create_dir_all(copy.join("specs")).unwrap();
        assert!(git(&copy, &["init", "-q"]).status.success());
        std::fs::write(copy.join(".gitignore"), "specs/\n").unwrap();
        std::fs::write(copy.join("kept.txt"), "one").unwrap();
        std::fs::write(copy.join("specs/plan.md"), "plan").unwrap();
        assert!(git(&copy, &["add", "-A"]).status.success());
        assert!(git(&copy, &["commit", "-q", "-m", "one"]).status.success());
        std::fs::write(copy.join("loose.txt"), "untracked").unwrap();

        let guard = read_only_guard(&copy).unwrap();
        std::fs::write(copy.join("kept.txt"), "changed").unwrap();
        std::fs::remove_file(copy.join("loose.txt")).unwrap();
        std::fs::write(copy.join("specs/plan.md"), "changed").unwrap();
        std::fs::write(copy.join("new.txt"), "new").unwrap();
        assert!(git(&copy, &["add", "kept.txt"]).status.success());
        let mut back = guard.restore().unwrap();
        back.sort();
        assert_eq!(back, ["kept.txt", "loose.txt", "new.txt", "specs/plan.md"]);
        assert_eq!(
            std::fs::read_to_string(copy.join("kept.txt")).unwrap(),
            "one"
        );
        assert_eq!(
            std::fs::read_to_string(copy.join("loose.txt")).unwrap(),
            "untracked"
        );
        assert_eq!(
            std::fs::read_to_string(copy.join("specs/plan.md")).unwrap(),
            "plan"
        );
        assert!(!copy.join("new.txt").exists());
        // Nothing changed: nothing put back.
        assert!(read_only_guard(&copy)
            .unwrap()
            .restore()
            .unwrap()
            .is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_guard_sees_files_git_was_told_to_overlook() {
        let dir = temp_dir("guard-hidden");
        let copy = dir.join("copy");
        std::fs::create_dir_all(&copy).unwrap();
        assert!(git(&copy, &["init", "-q"]).status.success());
        std::fs::write(copy.join("assumed.txt"), "one").unwrap();
        std::fs::write(copy.join("skipped.txt"), "one").unwrap();
        assert!(git(&copy, &["add", "-A"]).status.success());
        assert!(git(&copy, &["commit", "-q", "-m", "one"]).status.success());
        assert!(git(
            &copy,
            &["update-index", "--assume-unchanged", "assumed.txt"]
        )
        .status
        .success());
        assert!(
            git(&copy, &["update-index", "--skip-worktree", "skipped.txt"])
                .status
                .success()
        );

        let guard = read_only_guard(&copy).unwrap();
        std::fs::write(copy.join("assumed.txt"), "changed").unwrap();
        std::fs::write(copy.join("skipped.txt"), "changed").unwrap();
        let mut back = guard.restore().unwrap();
        back.sort();
        assert_eq!(back, ["assumed.txt", "skipped.txt"]);
        for name in ["assumed.txt", "skipped.txt"] {
            assert_eq!(std::fs::read_to_string(copy.join(name)).unwrap(), "one");
        }
        // The folder's own index keeps both marks.
        let listed = String::from_utf8_lossy(&git(&copy, &["ls-files", "-v"]).stdout).to_string();
        assert!(listed.contains("h assumed.txt"), "{listed}");
        assert!(listed.contains("S skipped.txt"), "{listed}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_guard_keeps_line_endings_and_the_branch() {
        let dir = temp_dir("guard-eol");
        let copy = dir.join("copy");
        std::fs::create_dir_all(&copy).unwrap();
        assert!(git(&copy, &["init", "-q"]).status.success());
        assert!(git(&copy, &["config", "core.autocrlf", "true"])
            .status
            .success());
        std::fs::write(copy.join("crlf.txt"), "a\r\nb\r\n").unwrap();
        assert!(git(&copy, &["add", "-A"]).status.success());
        assert!(git(&copy, &["commit", "-q", "-m", "one"]).status.success());
        let read = |args: &[&str]| {
            String::from_utf8_lossy(&git(&copy, args).stdout)
                .trim()
                .to_string()
        };
        let branch = read(&["symbolic-ref", "HEAD"]);
        let head = read(&["rev-parse", "HEAD"]);

        let guard = read_only_guard(&copy).unwrap();
        std::fs::write(copy.join("crlf.txt"), "changed\r\n").unwrap();
        assert!(git(&copy, &["switch", "-q", "-c", "elsewhere"])
            .status
            .success());
        assert!(git(&copy, &["commit", "-q", "-a", "-m", "two"])
            .status
            .success());
        assert_eq!(guard.restore().unwrap(), ["crlf.txt"]);
        // The bytes as they were on disk, not as git keeps them.
        assert_eq!(std::fs::read(copy.join("crlf.txt")).unwrap(), b"a\r\nb\r\n");
        assert_eq!(read(&["symbolic-ref", "HEAD"]), branch);
        assert_eq!(read(&["rev-parse", "HEAD"]), head);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_read_only_step_without_read_only_arguments_is_guarded() {
        let s = setup("readonly");
        let copy = s.dir.join("copy");
        assert!(git(&copy, &["init", "-q"]).status.success());
        std::fs::write(copy.join("a.txt"), "a").unwrap();
        assert!(git(&copy, &["add", "-A"]).status.success());
        assert!(git(&copy, &["commit", "-q", "-m", "a"]).status.success());
        let job = job(fake_agent(), &copy, &s.dir.join("run"), true);
        let running = start_with(&job, &s.ctx, &Unattended::default(), &rows()).unwrap();
        wait_text(&running, "FAKE-AGENT ready");
        // The prompt says to only read.
        wait_text(&running, "Only read in this step");
        say(&running, "FILE written.txt should not stay");
        wait_text(&running, "FILE written written.txt");
        say(&running, "SIGNAL done looked");
        assert_eq!(wait_for(&running, &short()), Outcome::Done);
        assert_eq!(running.put_back().unwrap(), ["written.txt"]);
        assert!(!copy.join("written.txt").exists());
    }

    #[test]
    fn a_read_only_step_with_read_only_arguments_is_guarded_too() {
        let s = setup("readonly-args");
        let copy = s.dir.join("copy");
        assert!(git(&copy, &["init", "-q"]).status.success());
        std::fs::write(copy.join("a.txt"), "a").unwrap();
        assert!(git(&copy, &["add", "-A"]).status.success());
        assert!(git(&copy, &["commit", "-q", "-m", "a"]).status.success());
        let part = Unattended {
            read_only_args: Some(vec!["--look-only".into()]),
            ..Unattended::default()
        };
        let job = job(fake_agent(), &copy, &s.dir.join("run"), true);
        let running = start_with(&job, &s.ctx, &part, &rows()).unwrap();
        wait_text(&running, "FAKE-AGENT ready");
        // Its read-only arguments went on the line, so it is not also told.
        wait_text(
            &running,
            "ARGS --model fake-model --look-only the step's prompt",
        );
        assert!(!running.screen().spaced_tail().contains("Only read in"));
        // The arguments did not hold (this agent writes anyway): still put back.
        say(&running, "FILE written.txt should not stay");
        wait_text(&running, "FILE written written.txt");
        say(&running, "SIGNAL done looked");
        assert_eq!(wait_for(&running, &short()), Outcome::Done);
        assert_eq!(running.put_back().unwrap(), ["written.txt"]);
        assert!(!copy.join("written.txt").exists());
        // A step that may write is never guarded.
        let job = super::fake_agent_tests::job(fake_agent(), &copy, &s.dir.join("run"), false);
        let running = start_with(&job, &s.ctx, &part, &rows()).unwrap();
        wait_text(&running, "FAKE-AGENT ready");
        say(&running, "FILE stays.txt it may write");
        wait_text(&running, "FILE written stays.txt");
        say(&running, "SIGNAL done wrote");
        assert_eq!(wait_for(&running, &short()), Outcome::Done);
        assert!(running.put_back().unwrap().is_empty());
        assert!(copy.join("stays.txt").exists());
    }

    #[test]
    fn a_read_only_start_leaves_out_the_bypass_arguments_and_names_the_script() {
        let s = setup("readonly-line");
        let copy = s.dir.join("copy");
        assert!(git(&copy, &["init", "-q"]).status.success());
        assert!(git(&copy, &["commit", "-q", "--allow-empty", "-m", "a"])
            .status
            .success());
        let agent = Agent::Custom(CustomAgent {
            id: "fake".into(),
            name: "Fake agent".into(),
            command: fake_agent_path().to_string_lossy().into_owned(),
            args: vec!["{bypass}".into(), "{model}".into(), "{prompt}".into()],
            prompt: String::new(),
            bypass_args: vec!["--yolo".into()],
            model_args: vec!["--model".into(), "{model}".into()],
            models: vec![],
        });
        let part = Unattended {
            read_only_args: Some(vec!["--only".into(), "Run(node \"{tool}\" *)".into()]),
            ..Unattended::default()
        };
        let rule = match_form(&format!("Run(node \"{}\" *)", tool_path(&s.ctx.tool)));
        assert!(!rule.contains("{tool}") && rule.contains("xsi.mjs"));
        let start = |agent: &Agent, part: &Unattended, read_only: bool| {
            let job = job(agent.clone(), &copy, &s.dir.join("run"), read_only);
            let running = start_with(&job, &s.ctx, part, &rows()).unwrap();
            wait_text(&running, "the step's prompt");
            let shown = (
                running.screen().spaced_tail(),
                running.screen().plain_tail(),
            );
            say(&running, "SIGNAL done seen");
            assert_eq!(wait_for(&running, &short()), Outcome::Done);
            shown
        };
        // Read-only: its own arguments with the script's path, no bypass.
        let (spaced, plain) = start(&agent, &part, true);
        assert!(spaced.contains("--only"), "{spaced}");
        assert!(!spaced.contains("--yolo"), "{spaced}");
        assert!(plain.contains(&rule), "{plain}");
        // A step that may write: bypass as before, no read-only arguments.
        let (spaced, _) = start(&agent, &part, false);
        assert!(
            spaced.contains("ARGS --yolo --model fake-model"),
            "{spaced}"
        );
        assert!(!spaced.contains("--only"), "{spaced}");
        // Read-only without read-only arguments: bypass stays, or its
        // questions would stop it; it is told to only read instead.
        let (spaced, _) = start(&agent, &Unattended::default(), true);
        assert!(
            spaced.contains("ARGS --yolo --model fake-model"),
            "{spaced}"
        );
        assert!(spaced.contains("Only read in this step"), "{spaced}");
    }

    #[test]
    fn an_agent_that_exits_at_once_is_seen_at_once() {
        let s = setup("at-once");
        let mut job = job(fake_agent(), &s.dir.join("copy"), &s.dir.join("run"), false);
        // It ends before it shows anything, as an agent that refuses to start.
        job.extra_env
            .push(("FAKE_AGENT_EXIT_AT_START".into(), "7".into()));
        let running = start_with(&job, &s.ctx, &Unattended::default(), &rows()).unwrap();
        let timing = Timing {
            remind_after: Duration::from_secs(60),
            silent_after: Duration::from_secs(120),
            poll: Duration::from_millis(50),
        };
        let started = Instant::now();
        match wait_for(&running, &timing) {
            Outcome::Crashed(reason) => assert!(reason.contains("code 7"), "{reason}"),
            other => panic!("not a crash: {other:?}"),
        }
        // Long before the reminder would be typed, and without it.
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "{:?}",
            started.elapsed()
        );
        assert!(!running.was_reminded());
        assert!(!running.screen().spaced_tail().contains("FAKE-AGENT ready"));
    }
}
