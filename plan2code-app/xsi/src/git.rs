//! The only place XSI calls git. Every call has a time limit, hands back its
//! output as bytes, and runs in an environment that can never stop to ask for
//! a sign-in: no terminal prompt, no credential manager window, no askpass
//! program, and ssh in batch mode unless the person set an ssh command of
//! their own. On Windows no console window appears.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Output, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

/// How long an ordinary call may take.
pub const LIMIT: Duration = Duration::from_secs(120);
/// How long a call that fills a folder with a project's files may take: a very
/// large project, or one whose files come from a server, needs more.
pub const FILL_LIMIT: Duration = Duration::from_secs(30 * 60);
/// How long a call that reaches a server may take.
pub const NETWORK_LIMIT: Duration = Duration::from_secs(30);
/// The ssh command XSI sets when the person set none: it never asks.
pub const BATCH_SSH: &str = "ssh -o BatchMode=yes";
/// Variables that would point git at another repository, index or work tree
/// than the folder named. Only a call's own options may set them.
const MISDIRECTING: [&str; 6] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_NAMESPACE",
];
const POLL: Duration = Duration::from_millis(10);

/// Why a git call gave no good answer.
#[derive(Debug)]
pub enum GitError {
    /// git could not be started (not installed, or not on the PATH).
    NotStarted(String),
    /// It ran past its time limit and was ended.
    TimedOut(Duration),
    /// It ended with a failure, and printed this.
    Failed {
        code: Option<i32>,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
}

impl GitError {
    /// What git printed on stderr, trimmed, or an empty string.
    pub fn stderr(&self) -> String {
        match self {
            GitError::Failed { stderr, .. } => String::from_utf8_lossy(stderr).trim().to_string(),
            _ => String::new(),
        }
    }
}

impl fmt::Display for GitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GitError::NotStarted(why) => write!(f, "git did not start ({why})"),
            GitError::TimedOut(limit) => {
                write!(f, "git did not finish within {} seconds", limit.as_secs())
            }
            GitError::Failed { code, .. } => {
                let said = self.stderr();
                // Git often prints progress or warnings before the error.
                let first = said
                    .lines()
                    .map(str::trim)
                    .find(|l| l.starts_with("fatal:") || l.starts_with("error:"))
                    // A warning or a hint is never why the call failed.
                    .or_else(|| {
                        said.lines().map(str::trim).find(|l| {
                            !l.is_empty() && !l.starts_with("warning:") && !l.starts_with("hint:")
                        })
                    })
                    .or_else(|| said.lines().map(str::trim).find(|l| !l.is_empty()))
                    .unwrap_or("");
                match (code, first.is_empty()) {
                    (_, false) => write!(f, "{first}"),
                    (Some(code), true) => write!(f, "git ended with code {code}"),
                    (None, true) => write!(f, "git was ended"),
                }
            }
        }
    }
}

impl std::error::Error for GitError {}

/// The extras one call may need.
#[derive(Clone, Debug)]
pub struct Options {
    pub limit: Duration,
    /// Extra variables, set after XSI's own.
    pub env: Vec<(OsString, OsString)>,
    /// Bytes written to git's input; without them its input is empty.
    pub stdin: Option<Vec<u8>>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            limit: LIMIT,
            env: Vec::new(),
            stdin: None,
        }
    }
}

impl Options {
    pub fn limit(limit: Duration) -> Options {
        Options {
            limit,
            ..Options::default()
        }
    }

    /// With `GIT_INDEX_FILE` set to `index`, so the folder's own index is left
    /// alone.
    pub fn with_index(mut self, index: &Path) -> Options {
        self.env
            .push(("GIT_INDEX_FILE".into(), index.as_os_str().to_owned()));
        self
    }

    pub fn with_stdin(mut self, bytes: Vec<u8>) -> Options {
        self.stdin = Some(bytes);
        self
    }

    pub fn with_env(mut self, key: &str, value: impl AsRef<OsStr>) -> Options {
        self.env.push((key.into(), value.as_ref().to_owned()));
        self
    }
}

/// Run `git -C <folder> <args>` with the default time limit.
pub fn git<S: AsRef<OsStr>>(folder: &Path, args: &[S]) -> Result<Output, GitError> {
    git_with(folder, args, &Options::default())
}

/// `git` for a call that fills a folder with files (`worktree add`,
/// `checkout -f`, `reset --hard`), with the time that may take.
pub fn fill<S: AsRef<OsStr>>(folder: &Path, args: &[S]) -> Result<Output, GitError> {
    git_with(folder, args, &Options::limit(FILL_LIMIT))
}

/// `git`, with a call's own options.
pub fn git_with<S: AsRef<OsStr>>(
    folder: &Path,
    args: &[S],
    options: &Options,
) -> Result<Output, GitError> {
    let mut command = Command::new("git");
    command.arg("-C").arg(folder).args(args);
    for name in MISDIRECTING {
        command.env_remove(name);
    }
    for (key, value) in no_prompt_env(folder) {
        command.env(key, value);
    }
    for (key, value) in &options.env {
        command.env(key, value);
    }
    run(command, options)
}

/// Stdout of a call that must succeed, as text with the ends trimmed.
pub fn text<S: AsRef<OsStr>>(folder: &Path, args: &[S]) -> Result<String, GitError> {
    text_with(folder, args, &Options::default())
}

pub fn text_with<S: AsRef<OsStr>>(
    folder: &Path,
    args: &[S],
    options: &Options,
) -> Result<String, GitError> {
    let out = git_with(folder, args, options)?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Whether a call ended well: for the questions git answers with its exit
/// code (`rev-parse --verify -q`, `check-ignore -q`, `merge-base
/// --is-ancestor`). `Err` only when git did not answer at all.
pub fn yes<S: AsRef<OsStr>>(folder: &Path, args: &[S]) -> Result<bool, GitError> {
    match git(folder, args) {
        Ok(_) => Ok(true),
        Err(GitError::Failed { .. }) => Ok(false),
        Err(other) => Err(other),
    }
}

/// Whether `older` is in the history of `newer`. Unlike with [`yes`], a git
/// that failed (exit code 128: a lock, a broken repository) is an error, not a
/// no.
pub fn is_ancestor(folder: &Path, older: &str, newer: &str) -> Result<bool, GitError> {
    match git(folder, &["merge-base", "--is-ancestor", older, newer]) {
        Ok(_) => Ok(true),
        Err(GitError::Failed { code: Some(1), .. }) => Ok(false),
        Err(other) => Err(other),
    }
}

/// `ask` up to four times, a moment apart: a git that fails on a computer
/// under load often works right after.
pub fn patiently<T>(ask: impl Fn() -> Result<T, GitError>) -> Result<T, GitError> {
    for _ in 0..3 {
        if let Ok(answer) = ask() {
            return Ok(answer);
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    ask()
}

/// The names in `-z` output, each as written (not trimmed), empty ones left
/// out.
pub fn split_z(bytes: &[u8]) -> Vec<String> {
    bytes
        .split(|b| *b == 0)
        .filter(|part| !part.is_empty())
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .collect()
}

/// `git --version` as (major, minor), from any folder.
pub fn version() -> Result<(u32, u32), GitError> {
    let out = git(&std::env::temp_dir(), &["--version"])?;
    parse_version(&String::from_utf8_lossy(&out.stdout)).ok_or_else(|| GitError::Failed {
        code: None,
        stdout: out.stdout,
        stderr: b"git printed a version XSI cannot read".to_vec(),
    })
}

/// "git version 2.56.1.windows.1" as (2, 56).
pub fn parse_version(said: &str) -> Option<(u32, u32)> {
    let number = said.trim().strip_prefix("git version ")?;
    let mut parts = number.split(['.', ' ']);
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    Some((major, minor))
}

/// The variables every call carries. `GIT_SSH_COMMAND` is left to the person
/// when they set one, in the environment or in git's settings.
pub fn no_prompt_env(folder: &Path) -> Vec<(&'static str, String)> {
    let mut env = vec![
        ("GIT_TERMINAL_PROMPT", "0".to_string()),
        ("GCM_INTERACTIVE", "never".to_string()),
        ("GIT_ASKPASS", String::new()),
        ("SSH_ASKPASS", String::new()),
        ("SSH_ASKPASS_REQUIRE", "never".to_string()),
        ("PATH", plan2code_app_lib::node_check::resolved_path()),
    ];
    if !own_ssh_command(folder) {
        env.push(("GIT_SSH_COMMAND", BATCH_SSH.to_string()));
    }
    env
}

/// Whether the person chose how ssh starts: `GIT_SSH_COMMAND` or `GIT_SSH` in
/// the environment, or `core.sshCommand` in git's settings for this folder.
/// The settings answer is kept per folder for the life of the program.
fn own_ssh_command(folder: &Path) -> bool {
    let set = |name: &str| std::env::var_os(name).is_some_and(|v| !v.is_empty());
    if set("GIT_SSH_COMMAND") || set("GIT_SSH") {
        return true;
    }
    static SEEN: OnceLock<Mutex<HashMap<PathBuf, bool>>> = OnceLock::new();
    let seen = SEEN.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(known) = seen.lock().ok().and_then(|map| map.get(folder).copied()) {
        return known;
    }
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(folder)
        .args(["config", "--get", "core.sshCommand"]);
    for name in MISDIRECTING {
        command.env_remove(name);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("PATH", plan2code_app_lib::node_check::resolved_path());
    let own = run(command, &Options::limit(Duration::from_secs(10)))
        .map(|out| !String::from_utf8_lossy(&out.stdout).trim().is_empty())
        .unwrap_or(false);
    if let Ok(mut map) = seen.lock() {
        map.insert(folder.to_path_buf(), own);
    }
    own
}

/// Start `command`, feed it, read both outputs whole, and end it when its time
/// is up.
fn run(mut command: Command, options: &Options) -> Result<Output, GitError> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    {
        // Its own process group, so a call past its limit ends with every
        // helper it started (ssh, a credential helper).
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
        .stdin(if options.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| GitError::NotStarted(e.to_string()))?;
    let stdout = pump(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = pump(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    if let (Some(bytes), Some(mut pipe)) = (options.stdin.clone(), child.stdin.take()) {
        // Written on its own thread: git may answer before it reads it all.
        thread::spawn(move || {
            let _ = pipe.write_all(&bytes);
        });
    }
    let started = Instant::now();
    let status: ExitStatus = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= options.limit => {
                end_tree(&mut child);
                return Err(GitError::TimedOut(options.limit));
            }
            Ok(None) => thread::sleep(POLL),
            Err(e) => return Err(GitError::NotStarted(e.to_string())),
        }
    };
    // A helper git left running (a credential cache) can hold the pipes open:
    // wait a short grace, then take what was read.
    let grace = Instant::now() + Duration::from_secs(3);
    let stdout = stdout.take(grace);
    let stderr = stderr.take(grace);
    if status.success() {
        Ok(Output {
            status,
            stdout,
            stderr,
        })
    } else {
        Err(GitError::Failed {
            code: status.code(),
            stdout,
            stderr,
        })
    }
}

/// One output of a child, read on its own thread.
struct Pumped {
    bytes: Arc<Mutex<Vec<u8>>>,
    reader: thread::JoinHandle<()>,
}

fn pump(pipe: Option<Box<dyn Read + Send>>) -> Pumped {
    let bytes = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&bytes);
    let reader = thread::spawn(move || {
        let Some(mut pipe) = pipe else { return };
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut all) = sink.lock() {
                        all.extend_from_slice(&chunk[..n]);
                    }
                }
            }
        }
    });
    Pumped { bytes, reader }
}

impl Pumped {
    fn take(self, until: Instant) -> Vec<u8> {
        while !self.reader.is_finished() && Instant::now() < until {
            thread::sleep(POLL);
        }
        if self.reader.is_finished() {
            let _ = self.reader.join();
        }
        let bytes = self.bytes.lock().map(|b| b.clone()).unwrap_or_default();
        bytes
    }
}

/// End `child` with every process it started.
pub(crate) fn end_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        if let Ok(group) = i32::try_from(child.id()) {
            // SAFETY: kill(2) takes plain integers and touches no memory.
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Keep the person's own git settings (signing, hooks, line endings) out of
/// this process's unit tests, as the fixture of the tests in `tests/` does.
#[cfg(test)]
pub(crate) fn made_up_settings() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let file = std::env::temp_dir().join(format!("xsi-unit-{}.gitconfig", std::process::id()));
        std::fs::write(
            &file,
            "[user]\n\tname = XSI test\n\temail = xsi@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n",
        )
        .unwrap();
        std::env::set_var("GIT_CONFIG_GLOBAL", &file);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_read_from_every_systems_wording() {
        assert_eq!(parse_version("git version 2.56.1.windows.1"), Some((2, 56)));
        assert_eq!(
            parse_version("git version 2.39.5 (Apple Git-154)"),
            Some((2, 39))
        );
        assert_eq!(parse_version("git version 2.40.0\n"), Some((2, 40)));
        assert_eq!(parse_version("nope"), None);
    }

    #[test]
    fn every_call_carries_the_no_prompt_variables() {
        let env = no_prompt_env(&std::env::temp_dir());
        let get = |k: &str| {
            env.iter()
                .find(|(key, _)| *key == k)
                .map(|(_, v)| v.clone())
        };
        assert_eq!(get("GIT_TERMINAL_PROMPT").as_deref(), Some("0"));
        assert_eq!(get("GCM_INTERACTIVE").as_deref(), Some("never"));
        assert_eq!(get("GIT_ASKPASS").as_deref(), Some(""));
        if std::env::var_os("GIT_SSH_COMMAND").is_none() && std::env::var_os("GIT_SSH").is_none() {
            assert_eq!(get("GIT_SSH_COMMAND").as_deref(), Some(BATCH_SSH));
        }
    }

    #[test]
    fn a_failed_call_says_what_git_printed() {
        let error = git(&std::env::temp_dir(), &["no-such-command-xsi"]).unwrap_err();
        assert!(matches!(error, GitError::Failed { .. }), "{error:?}");
        assert!(!error.to_string().is_empty());
        assert_eq!(split_z(b"a\0b c\0\0"), vec!["a", "b c"]);
    }

    #[test]
    fn a_failure_names_gits_error_line_over_its_progress() {
        let error = GitError::Failed {
            code: Some(128),
            stdout: Vec::new(),
            stderr: b"Preparing worktree (new branch 'XSI')\nwarning: in the working copy of 'a'\nfatal: a branch named 'XSI' already exists\n".to_vec(),
        };
        assert_eq!(
            error.to_string(),
            "fatal: a branch named 'XSI' already exists"
        );
        let error = GitError::Failed {
            code: Some(1),
            stdout: Vec::new(),
            stderr: b"\nsomething went wrong\n".to_vec(),
        };
        assert_eq!(error.to_string(), "something went wrong");
    }

    #[test]
    fn a_failure_with_no_error_line_is_not_named_by_a_warning_or_a_hint() {
        let error = GitError::Failed {
            code: Some(1),
            stdout: Vec::new(),
            stderr: b"warning: in the working copy of 'a', LF will be replaced by CRLF\nThe following paths are ignored by one of your .gitignore files:\nspecs\nhint: Use -f if you really want to add them.\n".to_vec(),
        };
        assert_eq!(
            error.to_string(),
            "The following paths are ignored by one of your .gitignore files:"
        );
        let only_warnings = GitError::Failed {
            code: Some(1),
            stdout: Vec::new(),
            stderr: b"warning: one\nhint: two\n".to_vec(),
        };
        assert_eq!(only_warnings.to_string(), "warning: one");
    }
}
