//! The commands the Implementation Loop runs on its own: the spec scripts, git,
//! the console's `post` and the person's quick check. Each call has a time
//! limit and keeps its output. No shell runs here except the quick check, whose
//! text comes only from `loop-setup.json` (never from a page message).

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::board_files;
use crate::console_supervisor::find_console_dir;
use crate::hosts::HostEntry;
use crate::round_boundary::TempIndex;

/// What a finished (or stopped) call left behind.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolRun {
    pub ok: bool,
    pub code: Option<i32>,
    pub output: String,
}

/// Output kept per call: the tail, which is where a failure says why.
const OUTPUT_LIMIT: usize = 200 * 1024;

/// What a stop says when too many files are staged to check.
pub const STAGED_TOO_LONG: &str =
    "too many changed files to check: add generated folders to .gitignore, then Resume";

/// Output kept for the staged-file list the commit gate checks (far above any real list).
const STAGED_LIST_LIMIT: usize = 64 * 1024 * 1024;

/// The limit for node and git calls.
pub const QUICK_LIMIT: Duration = Duration::from_secs(60);
/// The limit for the person's quick check.
pub const CHECK_LIMIT: Duration = Duration::from_secs(15 * 60);

const POLL: Duration = Duration::from_millis(25);

/// Appends `bytes`, dropping from the front when over `limit`.
fn append_tail(buf: &mut Vec<u8>, bytes: &[u8], limit: usize) {
    buf.extend_from_slice(bytes);
    if buf.len() > limit {
        let excess = buf.len() - limit;
        buf.drain(..excess);
    }
}

fn pump<R: Read + Send + 'static>(
    mut source: R,
    sink: Arc<Mutex<Vec<u8>>>,
    keep: Keep,
    cut: Arc<AtomicBool>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match source.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut buf) = sink.lock() {
                        match keep {
                            Keep::Tail(cap) => append_tail(&mut buf, &chunk[..n], cap),
                            Keep::Head(cap) => {
                                let room = cap.saturating_sub(buf.len()).min(n);
                                buf.extend_from_slice(&chunk[..room]);
                                if room < n {
                                    cut.store(true, Ordering::Relaxed);
                                }
                            }
                        }
                    }
                }
            }
        }
    })
}

/// Run `cmd` to its end or `limit`, with `stdin` written when given. Stdout and
/// stderr share one kept `output`. The child is killed when the limit passes.
fn run_limited(cmd: Command, stdin: Option<&str>, limit: Duration) -> ToolRun {
    run_limited_with(cmd, stdin, limit, true)
}

/// `run_limited`, with stderr dropped when `keep_stderr` is false: a list read
/// from stdout must not be mixed with a warning git printed beside it.
fn run_limited_with(
    cmd: Command,
    stdin: Option<&str>,
    limit: Duration,
    keep_stderr: bool,
) -> ToolRun {
    run_capped(cmd, stdin, limit, keep_stderr, Keep::Tail(OUTPUT_LIMIT)).0
}

/// Which part of a long output a call keeps.
#[derive(Clone, Copy)]
enum Keep {
    /// The last `n` bytes, where a failure says why.
    Tail(usize),
    /// The first `n` bytes; anything after is read and dropped, and the call
    /// reports it was cut. For a list a safety check must read whole.
    Head(usize),
}

/// `run_limited_with` with the part kept chosen, and whether output was dropped.
fn run_capped(
    cmd: Command,
    stdin: Option<&str>,
    limit: Duration,
    keep_stderr: bool,
    keep: Keep,
) -> (ToolRun, bool) {
    let (run, cut, _) = run_capped_bytes(cmd, stdin.map(str::as_bytes), limit, keep_stderr, keep);
    (run, cut)
}

/// `run_capped` that also hands back the kept output as the bytes the child
/// wrote: a path list read from git must not pass through a lossy decode, or a
/// name that is not UTF-8 no longer names its file.
fn run_capped_bytes(
    cmd: Command,
    stdin: Option<&[u8]>,
    limit: Duration,
    keep_stderr: bool,
    keep: Keep,
) -> (ToolRun, bool, Vec<u8>) {
    run_started(cmd, stdin, limit, keep_stderr, keep).unwrap_or_else(|e| {
        (
            ToolRun {
                ok: false,
                code: None,
                output: format!("could not start: {e}"),
            },
            false,
            Vec::new(),
        )
    })
}

/// `run_capped_bytes`, with a program that could not be started as its error.
fn run_started(
    mut cmd: Command,
    stdin: Option<&[u8]>,
    limit: Duration,
    keep_stderr: bool,
    keep: Keep,
) -> std::io::Result<(ToolRun, bool, Vec<u8>)> {
    let cut = Arc::new(AtomicBool::new(false));
    cmd.env("PATH", crate::node_check::resolved_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    {
        // Its own process group, so a timeout can end every descendant at once.
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.stdin(if stdin.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(if keep_stderr {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    let mut child = cmd.spawn()?;
    let sink = Arc::new(Mutex::new(Vec::new()));
    let readers = [
        child
            .stdout
            .take()
            .map(|s| pump(s, Arc::clone(&sink), keep, Arc::clone(&cut))),
        child
            .stderr
            .take()
            .map(|s| pump(s, Arc::clone(&sink), keep, Arc::clone(&cut))),
    ];
    if let (Some(text), Some(mut pipe)) = (stdin, child.stdin.take()) {
        // A child that exits before reading closes the pipe: not an error here.
        let _ = pipe.write_all(text);
    }
    let pid = child.id();
    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if started.elapsed() >= limit {
                    timed_out = true;
                    kill_tree(pid);
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                thread::sleep(POLL);
            }
            Err(_) => break None,
        }
    };
    // A descendant that outlives the child can keep the pipes open: wait a
    // short grace for the readers, then leave them behind.
    let grace = Instant::now() + Duration::from_secs(3);
    for reader in readers.into_iter().flatten() {
        while !reader.is_finished() && Instant::now() < grace {
            thread::sleep(POLL);
        }
        if reader.is_finished() {
            let _ = reader.join();
        }
    }
    let raw = sink.lock().map(|buf| buf.clone()).unwrap_or_default();
    let mut output = String::from_utf8_lossy(&raw).into_owned();
    if timed_out {
        if !output.is_empty() && !output.ends_with('\n') {
            output.push('\n');
        }
        output.push_str(&format!("(stopped after {})", describe_limit(limit)));
    }
    Ok((
        ToolRun {
            ok: status.is_some_and(|s| s.success()),
            code: status.and_then(|s| s.code()),
            output,
        },
        cut.load(Ordering::Relaxed),
        raw,
    ))
}

/// "1 minute", "15 minutes", "2 seconds".
fn describe_limit(limit: Duration) -> String {
    let secs = limit.as_secs();
    let (n, unit) = if secs >= 60 {
        (secs / 60, "minute")
    } else {
        (secs.max(1), "second")
    };
    format!("{n} {unit}{}", if n == 1 { "" } else { "s" })
}

/// End a call's whole process tree, not just the program it started.
fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x08000000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        // The child leads its own process group (see run_limited): a negative
        // pid ends the whole group, grandchildren included.
        if let Ok(pgid) = i32::try_from(pid) {
            // SAFETY: kill(2) takes plain integers and touches no memory.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
}

fn node_script(script: &Path, project: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("node");
    cmd.arg(script).args(args).current_dir(project);
    cmd
}

fn git(project: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(project);
    cmd
}

/// A skill script (`specs.mjs`, `commit-msg.mjs`): beside the console's skill
/// first (`<console dir>/../../scripts/`), then the Implement skills' own.
pub fn skill_script(name: &str) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    // Tests run the repository's own scripts, so they need no installed skill
    // (CI has none) and cannot drift from the source.
    #[cfg(test)]
    candidates.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../src/skill-scripts")
            .join(name),
    );
    if let Ok(console) = find_console_dir() {
        if let Some(skill) = console.parent().and_then(Path::parent) {
            candidates.push(skill.join("scripts").join(name));
        }
    }
    if let Some(home) = std::env::home_dir() {
        let skills = home.join(".agents").join("skills");
        for skill in ["plan2code-3-implement", "plan2code-3-implement-review"] {
            candidates.push(skills.join(skill).join("scripts").join(name));
        }
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn script_or_err(name: &str) -> Result<PathBuf, String> {
    skill_script(name).ok_or_else(|| format!("the Plan2Code skill script {name} is not installed"))
}

/// `specs.mjs status <spec>`, parsed.
pub fn specs_status(project: &Path, spec: &str) -> Result<serde_json::Value, String> {
    let script = script_or_err("specs.mjs")?;
    let run = run_limited(
        node_script(&script, project, &["status", spec]),
        None,
        QUICK_LIMIT,
    );
    parse_json_object(&run)
}

/// `specs.mjs mark <spec> --phase N --to done`.
pub fn specs_mark_done(project: &Path, spec: &str, phase: u32) -> ToolRun {
    specs_mark(project, spec, phase, "done")
}

/// `specs.mjs mark <spec> --phase N --to <to>` (`in-progress` reopens a phase).
pub fn specs_mark(project: &Path, spec: &str, phase: u32, to: &str) -> ToolRun {
    let script = match script_or_err("specs.mjs") {
        Ok(script) => script,
        Err(output) => {
            return ToolRun {
                ok: false,
                code: None,
                output,
            }
        }
    };
    let phase = phase.to_string();
    run_limited(
        node_script(
            &script,
            project,
            &["mark", spec, "--phase", &phase, "--to", to],
        ),
        None,
        QUICK_LIMIT,
    )
}

/// `commit-msg.mjs --subject <subject>`: the checked message (the Loop stages
/// its own files through `git_add_listed`, so no add is asked for). The
/// script's own subject checks are the only ones.
pub fn commit_message(project: &Path, subject: &str) -> Result<String, String> {
    let script = script_or_err("commit-msg.mjs")?;
    let run = run_limited(
        node_script(&script, project, &["--subject", subject]),
        None,
        QUICK_LIMIT,
    );
    parse_commit_msg(&run.output)
}

/// What `commit-msg.mjs` printed, read without a shell: its `message` when
/// `ok`, otherwise its error, otherwise whatever it printed.
fn parse_commit_msg(stdout: &str) -> Result<String, String> {
    let run = ToolRun {
        ok: true,
        code: Some(0),
        output: stdout.to_string(),
    };
    let value = parse_json_object(&run).map_err(|_| stdout.trim().to_string())?;
    if value["ok"].as_bool() == Some(true) {
        if let Some(message) = value["message"].as_str() {
            return Ok(message.to_string());
        }
    }
    // `error` is a machine code; `message` is the human text.
    Err(value["message"]
        .as_str()
        .or_else(|| value["error"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| stdout.trim().to_string()))
}

/// `git add` of exactly `paths` (relative to the repository's top folder
/// `top`), read from stdin NUL-separated and taken literally: no command line
/// to outgrow, no quoting, and a name such as `[id].tsx` is a file, not a
/// pattern. A deletion already staged is left out: git refuses a path it no
/// longer finds. Nothing to stage is a success.
pub fn git_add_listed(top: &Path, paths: &[GitPath]) -> ToolRun {
    let paths: Vec<&GitPath> = paths.iter().filter(|path| !path.staged_gone).collect();
    if paths.is_empty() {
        return ToolRun {
            ok: true,
            code: Some(0),
            output: String::new(),
        };
    }
    let mut list = Vec::new();
    for path in paths {
        list.extend_from_slice(&path.bytes);
        list.push(0);
    }
    let cmd = git(
        top,
        &[
            "--literal-pathspecs",
            "add",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
        ],
    );
    run_capped_bytes(
        cmd,
        Some(&list),
        QUICK_LIMIT,
        true,
        Keep::Tail(OUTPUT_LIMIT),
    )
    .0
}

/// `git commit -F -` with the message on stdin: no shell, nothing quoted.
pub fn git_commit(project: &Path, message: &str) -> ToolRun {
    git_commit_with(project, message, QUICK_LIMIT)
}

/// `git_commit` with its own time limit: a slow hook is not killed at the
/// limit of the quick calls. No board is in the commit, whatever a hook staged
/// (`keep_boards_out`), and none is left in the index.
pub fn git_commit_with(project: &Path, message: &str, limit: Duration) -> ToolRun {
    let done = commit_without_boards(
        project,
        git(project, &["commit", "-F", "-"]),
        message,
        limit,
    );
    // A board still staged is in no commit, and the next one takes it out first.
    let _ = git_unstage_boards(project);
    done
}

/// Run `cmd`, a `git commit -F -`, and take out any board a hook put in. A
/// commit that could not be cleaned is a failure.
fn commit_without_boards(project: &Path, cmd: Command, message: &str, limit: Duration) -> ToolRun {
    let before = match git_head_now(project) {
        Ok(before) => before,
        Err(output) => {
            return ToolRun {
                ok: false,
                code: None,
                output,
            }
        }
    };
    let mut done = run_limited(cmd, Some(message), limit);
    // Asked after a failure too: a commit cut off in a late hook was made.
    if let Err(why) = keep_boards_out(project, before.as_deref(), false, limit) {
        done.ok = false;
        done.output = why;
    }
    done
}

/// The commit `HEAD` names, `None` before a first commit.
pub fn git_head_now(project: &Path) -> Result<Option<String>, String> {
    let run = run_limited_with(
        git(project, &["rev-parse", "--verify", "-q", "HEAD"]),
        None,
        QUICK_LIMIT,
        false,
    );
    let id = run.output.trim();
    match run.code {
        Some(0) if is_full_id(id) => Ok(Some(id.to_string())),
        Some(1) if id.is_empty() => Ok(None),
        _ => Err("git could not read the current commit".to_string()),
    }
}

fn is_full_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.chars().all(|c| c.is_ascii_hexdigit())
}

/// After a `git commit` made on top of `before`: when the new commit changes a
/// board, put a copy without that change in its place. Boards leave the index
/// before a commit, but a hook that stages files (`git add -A`) runs after
/// that. The commit's other files, message, author and signing stay, no hook
/// runs again, and neither the index nor any file is touched. A commit that
/// cannot be cleaned, or holds nothing else (unless `allow_empty`), is taken
/// back: its changes are uncommitted again, and the error says why.
pub fn keep_boards_out(
    project: &Path,
    before: Option<&str>,
    allow_empty: bool,
    limit: Duration,
) -> Result<(), String> {
    let unchecked =
        |why: String| format!("the new commit could not be checked for canvas boards: {why}");
    let Some(made) = git_head_now(project).map_err(unchecked)? else {
        return Ok(());
    };
    if before == Some(made.as_str()) {
        return Ok(());
    }
    let base = match before {
        Some(id) => id.to_string(),
        // The empty tree, by the id this repository's hash gives it.
        None => git_said(
            git(project, &["hash-object", "-t", "tree", "--stdin"]),
            b"",
            QUICK_LIMIT,
        )
        .and_then(|id| one_id(&id))
        .map_err(unchecked)?,
    };
    let boards = board_entries(project, &made, &base).map_err(unchecked)?;
    if boards.is_empty() {
        return Ok(());
    }
    let short = &made[..7];
    let parts = git_data(git(project, &["cat-file", "commit", &made]), QUICK_LIMIT)
        .and_then(|raw| CommitParts::read(&raw).ok_or_else(|| "it does not parse".to_string()))
        .map_err(unchecked)?;
    // A hook that makes commits of its own: nothing here may rewrite those.
    if parts.parents.first().map(String::as_str) != before {
        return Err(format!(
            "commit {short} holds a canvas board, and a git hook made other commits too: take the board out by hand"
        ));
    }
    let Err(why) = replace_without(project, &made, &base, &parts, &boards, allow_empty, limit)
    else {
        return Ok(());
    };
    let back = match before {
        Some(id) => git(project, &["update-ref", "HEAD", id, &made]),
        None => git(project, &["update-ref", "-d", "HEAD", &made]),
    };
    Err(match git_said(back, b"", QUICK_LIMIT) {
        Ok(_) => format!("a git hook added a canvas board, so the commit was taken back: {why}"),
        Err(e) => format!("commit {short} holds a canvas board and could not be taken back: {e}"),
    })
}

/// What `git update-index -z --index-info` reads to put every board that
/// differs between `made` and `base` back to what `base` holds.
fn board_entries(project: &Path, made: &str, base: &str) -> Result<Vec<u8>, String> {
    let mut cmd = git(project, &["diff-tree", "-r", "-z", "--raw", "--no-renames"]);
    cmd.args([made, base, "--", board_files::ONLY]);
    let raw = git_data(cmd, QUICK_LIMIT)?;
    let mut entries = Vec::new();
    // `:<mode> <mode> <id> <id> <status>`, then the path, each ended by a NUL.
    let mut fields = raw.split(|b| *b == 0).filter(|field| !field.is_empty());
    while let Some(head) = fields.next() {
        let head = String::from_utf8_lossy(head).into_owned();
        let words: Vec<&str> = head.split(' ').collect();
        let ([_, mode, _, id, _], Some(path)) = (&words[..], fields.next()) else {
            return Err("git's list of boards could not be read".to_string());
        };
        // A mode of 0 takes the path out.
        entries.extend_from_slice(format!("{mode} {id}\t").as_bytes());
        entries.extend_from_slice(path);
        entries.push(0);
    }
    Ok(entries)
}

/// Commit `made` again with the board entries `boards` in it, and move `HEAD`
/// from `made` to that. `HEAD` moves last, so a failure changes nothing.
fn replace_without(
    project: &Path,
    made: &str,
    base: &str,
    parts: &CommitParts,
    boards: &[u8],
    allow_empty: bool,
    limit: Duration,
) -> Result<(), String> {
    let temp = TempIndex::new();
    let in_temp = |args: &[&str], stdin: &[u8]| {
        let mut cmd = git(project, args);
        cmd.env("GIT_INDEX_FILE", &temp.0);
        git_said(cmd, stdin, QUICK_LIMIT)
    };
    in_temp(&["read-tree", made], b"")?;
    in_temp(&["update-index", "-z", "--index-info"], boards)?;
    let tree = one_id(&in_temp(&["write-tree"], b"")?)?;
    let base_tree = git(project, &["rev-parse", &format!("{base}^{{tree}}")]);
    if !allow_empty && tree == one_id(&git_said(base_tree, b"", QUICK_LIMIT)?)? {
        return Err("there was nothing else to commit".to_string());
    }
    let mut cmd = git(project, &["commit-tree", &tree]);
    for parent in &parts.parents {
        cmd.args(["-p", parent]);
    }
    if parts.signed {
        cmd.arg("-S");
    }
    cmd.env("GIT_AUTHOR_NAME", &parts.author[0])
        .env("GIT_AUTHOR_EMAIL", &parts.author[1])
        .env("GIT_AUTHOR_DATE", &parts.author[2]);
    let clean = one_id(&git_said(cmd, &parts.message, limit)?)?;
    let why = "commit: canvas boards left out";
    let args = ["update-ref", "-m", why, "HEAD", &clean, made];
    git_said(git(project, &args), b"", QUICK_LIMIT).map(drop)
}

/// The parts of a commit that its copy keeps.
struct CommitParts {
    parents: Vec<String>,
    /// Name, email and date, as `GIT_AUTHOR_*` take them.
    author: [String; 3],
    signed: bool,
    message: Vec<u8>,
}

impl CommitParts {
    /// Read `git cat-file commit`: header lines, an empty line, the message.
    fn read(raw: &[u8]) -> Option<CommitParts> {
        let end = raw.windows(2).position(|two| two == b"\n\n")?;
        let head = String::from_utf8_lossy(&raw[..end]).into_owned();
        let all = |key: &'static str| head.lines().filter_map(move |line| line.strip_prefix(key));
        let (name, rest) = all("author ").next()?.split_once(" <")?;
        let (email, date) = rest.rsplit_once("> ")?;
        Some(CommitParts {
            parents: all("parent ").map(str::to_string).collect(),
            author: [name.into(), email.into(), format!("@{date}")],
            signed: all("gpgsig").next().is_some(),
            message: raw[end + 2..].to_vec(),
        })
    }
}

/// What a git call that must succeed wrote, or why it failed.
fn git_said(cmd: Command, stdin: &[u8], limit: Duration) -> Result<String, String> {
    let keep = Keep::Tail(OUTPUT_LIMIT);
    let (run, _, _) = run_capped_bytes(cmd, Some(stdin), limit, true, keep);
    if run.ok {
        Ok(run.output)
    } else {
        Err(run.output.trim().to_string())
    }
}

/// `git_said` for data that must be whole and hold no warning git printed.
fn git_data(cmd: Command, limit: Duration) -> Result<Vec<u8>, String> {
    let keep = Keep::Head(STAGED_LIST_LIMIT);
    let (run, cut, raw) = run_capped_bytes(cmd, None, limit, false, keep);
    if run.ok && !cut {
        Ok(raw)
    } else {
        Err("git gave no whole answer".to_string())
    }
}

/// The object id in what a git call printed.
fn one_id(said: &str) -> Result<String, String> {
    said.lines()
        .map(str::trim)
        .find(|line| is_full_id(line))
        .map(str::to_string)
        .ok_or_else(|| "git did not return a full id".to_string())
}

/// `git add -- <paths>`: stage exactly these files. A path git ignores (a
/// `specs/` folder in `.gitignore`) is left out, as `git add -A` leaves it out,
/// not refused.
pub fn git_add_paths(project: &Path, paths: &[&Path]) -> ToolRun {
    let wanted: Vec<&Path> = paths
        .iter()
        .copied()
        .filter(|path| {
            let mut cmd = git(project, &["check-ignore", "-q", "--"]);
            cmd.arg(path);
            !run_limited(cmd, None, QUICK_LIMIT).ok
        })
        .collect();
    if wanted.is_empty() {
        return ToolRun {
            ok: true,
            code: Some(0),
            output: String::new(),
        };
    }
    let mut cmd = git(project, &["add", "--"]);
    cmd.args(wanted);
    run_limited(cmd, None, QUICK_LIMIT)
}

/// A path git printed, relative to the repository's top folder: the bytes as
/// git wrote them (so a name that is not UTF-8 still reaches its file) and the
/// same name made readable, for messages and for comparing with name lists.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GitPath {
    pub bytes: Vec<u8>,
    pub shown: String,
    /// The index already holds this path's deletion: nothing is left to stage.
    pub staged_gone: bool,
}

impl GitPath {
    pub fn from_bytes(bytes: &[u8]) -> GitPath {
        GitPath {
            bytes: bytes.to_vec(),
            shown: String::from_utf8_lossy(bytes).into_owned(),
            staged_gone: false,
        }
    }

    /// The file on disk under `top`. On Unix the name is the exact bytes; git
    /// writes UTF-8 names on Windows, where a file name cannot be anything else.
    pub fn under(&self, top: &Path) -> PathBuf {
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            top.join(std::ffi::OsStr::from_bytes(&self.bytes))
        }
        #[cfg(not(unix))]
        {
            top.join(&self.shown)
        }
    }
}

/// The names of the staged files, as `git diff --cached --name-only -z` prints
/// them: NUL-separated, so no path is quoted, and read as bytes.
pub fn git_staged(project: &Path) -> Result<Vec<GitPath>, String> {
    git_staged_capped(project, STAGED_LIST_LIMIT)
}

/// `git_staged` with the size the list may reach. The secret and size gate
/// reads every staged name, so a list over the cap fails closed rather than
/// being checked in part.
fn git_staged_capped(project: &Path, cap: usize) -> Result<Vec<GitPath>, String> {
    let (run, cut, raw) = run_capped_bytes(
        git(project, &["diff", "--cached", "--name-only", "-z"]),
        None,
        QUICK_LIMIT,
        false,
        Keep::Head(cap),
    );
    if !run.ok {
        return Err(run.output.trim().to_string());
    }
    if cut {
        return Err(STAGED_TOO_LONG.to_string());
    }
    Ok(split_nul(&raw))
}

fn split_nul(bytes: &[u8]) -> Vec<GitPath> {
    bytes
        .split(|b| *b == 0)
        .filter(|name| !name.is_empty())
        .map(GitPath::from_bytes)
        .collect()
}

/// The repository's top folder: staged names are relative to it, not to
/// `project`, which may be a subfolder.
pub fn git_toplevel(project: &Path) -> Option<PathBuf> {
    let run = run_limited_with(
        git(project, &["rev-parse", "--show-toplevel"]),
        None,
        QUICK_LIMIT,
        false,
    );
    let top = run.output.trim();
    (run.ok && !top.is_empty()).then(|| PathBuf::from(top))
}

/// Whether `HEAD` names a commit (false in a repository with no commit yet).
fn git_has_head(project: &Path) -> bool {
    run_limited(
        git(project, &["rev-parse", "--verify", "-q", "HEAD"]),
        None,
        QUICK_LIMIT,
    )
    .ok
}

/// Take everything out of the index again; the files keep their contents.
pub fn git_unstage_all(project: &Path) -> ToolRun {
    if git_has_head(project) {
        run_limited(git(project, &["reset", "-q"]), None, QUICK_LIMIT)
    } else {
        // Before a first commit there is no HEAD to reset to.
        run_limited(
            git(project, &["rm", "-r", "--cached", "-q", ":/"]),
            None,
            QUICK_LIMIT,
        )
    }
}

/// Refuses while a merge, a rebase, a cherry-pick or a revert is open in `project`. A
/// loop's commit would finish it without the boards it brought
/// (`git_unstage_boards`), and history would then read as if this side had
/// thrown them away. A board in conflict is no reason for `git_changed` to call
/// the tree unclean, so a start asks here.
pub fn refuse_open_merge(project: &Path) -> Result<(), String> {
    let open = |head: &str| {
        let args = ["rev-parse", "-q", "--verify", head];
        run_limited(git(project, &args), None, QUICK_LIMIT).ok
    };
    // git's own files, which a linked worktree keeps outside its `.git`.
    let git_file = |name: &str| {
        let args = ["rev-parse", "--git-path", name];
        let run = run_limited_with(git(project, &args), None, QUICK_LIMIT, false);
        // No path when git cannot say: joined, an empty one is the project itself.
        if run.ok {
            project.join(run.output.trim())
        } else {
            PathBuf::new()
        }
    };
    // Looked for first: a rebase stopped at a conflict sets none of the marks
    // below in some git versions, and CHERRY_PICK_HEAD in others.
    let what = if git_file("rebase-apply/applying").exists() {
        "git am"
    } else if git_file("rebase-merge").is_dir() || git_file("rebase-apply").is_dir() {
        "rebase"
    } else if open("MERGE_HEAD") {
        "merge"
    } else if open("CHERRY_PICK_HEAD") {
        "cherry-pick"
    } else if open("REVERT_HEAD") {
        "revert"
    } else {
        // Between two commits of a longer cherry-pick or revert neither is set,
        // only the list of what is left to do.
        let todo = std::fs::read_to_string(git_file("sequencer/todo")).unwrap_or_default();
        match todo.split_whitespace().next() {
            Some("revert") => "revert",
            Some(_) => "cherry-pick",
            None => return Ok(()),
        }
    };
    Err(format!(
        "A {what} is still open. Finish it or abort it first."
    ))
}

/// Take every staged board out of the index; the files keep their contents.
/// `None` when no board is staged. A board moved out of its folder counts too:
/// its old name is staged as deleted, which `git_staged` does not name.
pub fn git_unstage_boards(project: &Path) -> Option<ToolRun> {
    let mut look = git(project, &["diff", "--cached", "--quiet", "--no-renames"]);
    look.args(["--", board_files::ONLY]);
    let staged = run_limited(look, None, QUICK_LIMIT);
    match staged.code {
        Some(0) => return None,
        Some(1) => {}
        // git could not say: its answer is the failure.
        _ => return Some(staged),
    }
    let mut cmd = if git_has_head(project) {
        git(project, &["reset", "-q"])
    } else {
        // Before a first commit. Forced: git refuses to drop a file edited
        // since it was staged, and with --cached the file itself is safe.
        let args = ["rm", "-r", "-f", "--cached", "-q", "--ignore-unmatch"];
        git(project, &args)
    };
    cmd.args(["--", board_files::ONLY]);
    Some(run_limited(cmd, None, QUICK_LIMIT))
}

/// What each of `paths` (from the repository's top folder) held in the last
/// commit, in order; `None` for one it does not hold or git could not read.
pub fn git_head_files(project: &Path, paths: &[GitPath]) -> Vec<Option<Vec<u8>>> {
    const LIMIT: usize = 64 * 1024 * 1024;
    if paths.is_empty() {
        return Vec::new();
    }
    let mut ask = Vec::new();
    for path in paths {
        ask.extend_from_slice(b"HEAD:");
        // One name per line, so a name with a line break cannot be asked for:
        // an empty name keeps its place and answers as a folder.
        if !path.bytes.contains(&b'\n') {
            ask.extend_from_slice(&path.bytes);
        }
        ask.push(b'\n');
    }
    let (_, _, raw) = run_capped_bytes(
        git(project, &["cat-file", "--batch"]),
        Some(&ask),
        QUICK_LIMIT,
        false,
        Keep::Head(LIMIT),
    );
    let mut files = batch_files(&raw);
    files.resize(paths.len(), None);
    files
}

/// Read `git cat-file --batch`: `<id> <type> <size>`, that many bytes and a
/// line break for each name found, one line ending in `missing` for the rest.
fn batch_files(mut raw: &[u8]) -> Vec<Option<Vec<u8>>> {
    let mut files = Vec::new();
    while let Some(end) = raw.iter().position(|b| *b == b'\n') {
        let line = String::from_utf8_lossy(&raw[..end]).into_owned();
        raw = &raw[end + 1..];
        let words: Vec<&str> = line.split(' ').collect();
        let size = match words[..] {
            [_, _, size] => size.parse::<usize>().ok(),
            _ => None,
        };
        let Some(size) = size else {
            files.push(None);
            continue;
        };
        // Cut short: this one and all after it are not known.
        let Some(text) = raw.get(..size) else {
            break;
        };
        files.push((words[1] == "blob").then(|| text.to_vec()));
        raw = raw.get(size + 1..).unwrap_or_default();
    }
    files
}

/// The branch `HEAD` is on: `Ok(None)` for a detached HEAD, an error when
/// `project` is not a git repository.
pub fn git_branch(project: &Path) -> Result<Option<String>, String> {
    let run = run_limited(
        git(project, &["symbolic-ref", "--short", "-q", "HEAD"]),
        None,
        QUICK_LIMIT,
    );
    let name = run.output.trim();
    if run.ok && !name.is_empty() {
        return Ok(Some(name.to_string()));
    }
    // `symbolic-ref -q` exits 1 and prints nothing for a detached HEAD; any
    // other failure (not a repository, git missing) prints something.
    if run.code == Some(1) && name.is_empty() {
        return Ok(None);
    }
    Err(name.to_string())
}

/// Whether `hash` names a commit in this repository.
pub fn git_commit_exists(project: &Path, hash: &str) -> bool {
    if hash.is_empty() || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    let target = format!("{hash}^{{commit}}");
    run_limited(
        git(project, &["cat-file", "-e", &target]),
        None,
        QUICK_LIMIT,
    )
    .ok
}

pub fn git_head_short(project: &Path) -> Option<String> {
    let run = run_limited(
        git(project, &["rev-parse", "--short", "HEAD"]),
        None,
        QUICK_LIMIT,
    );
    let hash = run.output.trim();
    (run.ok && !hash.is_empty()).then(|| hash.to_string())
}

/// The full hash of `HEAD` (40 or 64 hex characters), or why there is none.
pub fn git_head_full(project: &Path) -> Result<String, String> {
    let run = run_limited(git(project, &["rev-parse", "HEAD"]), None, QUICK_LIMIT);
    let hash = run.output.trim();
    if !run.ok {
        return Err("git could not read the current commit".to_string());
    }
    if !matches!(hash.len(), 40 | 64) || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("git did not return a full commit id".to_string());
    }
    Ok(hash.to_string())
}

/// git talking to the remote with nobody there: it never asks for a password,
/// and its messages are the English ones the loop reads.
fn git_remote(project: &Path, args: &[&str]) -> Command {
    let mut cmd = git(project, args);
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("LC_ALL", "C");
    cmd
}

/// The address of `remote`, or `None` when the repository has no such remote.
pub fn git_remote_url(project: &Path, remote: &str) -> Option<String> {
    let run = run_limited_with(
        git(project, &["remote", "get-url", remote]),
        None,
        QUICK_LIMIT,
        false,
    );
    let url = run.output.trim();
    (run.ok && !url.is_empty()).then(|| url.to_string())
}

/// The commit `branch` is at on `origin` now, `None` when it is not there.
pub fn git_remote_head(project: &Path, branch: &str) -> Result<Option<String>, String> {
    let name = format!("refs/heads/{branch}");
    let run = run_limited(
        git_remote(project, &["ls-remote", "--heads", "origin", &name]),
        None,
        QUICK_LIMIT,
    );
    if !run.ok {
        return Err(run.output.trim().to_string());
    }
    Ok(run.output.lines().find_map(|line| {
        let (sha, found) = line.split_once('\t')?;
        (found.trim() == name).then(|| sha.to_string())
    }))
}

/// Whether `older` is `newer` or one of the commits behind it. A commit this
/// repository does not have is neither.
pub fn git_is_ancestor(project: &Path, older: &str, newer: &str) -> bool {
    run_limited(
        git(project, &["merge-base", "--is-ancestor", older, newer]),
        None,
        QUICK_LIMIT,
    )
    .ok
}

/// The commits a push of `branch` would send, newest first: those not on
/// `origin`'s branch, read fresh, or, when the branch is not there yet, those
/// on none of `origin`'s branches this repository knows of.
pub fn git_unpushed(project: &Path, branch: &str) -> Result<Vec<String>, String> {
    let known = format!("refs/remotes/origin/{branch}");
    let range = if git_remote_head(project, branch)?.is_some() {
        let spec = format!("+refs/heads/{branch}:{known}");
        let fetched = run_limited(
            git_remote(project, &["fetch", "--no-tags", "origin", &spec]),
            None,
            QUICK_LIMIT,
        );
        if !fetched.ok {
            return Err(fetched.output.trim().to_string());
        }
        vec![format!("{known}..HEAD")]
    } else {
        ["HEAD", "--not", "--remotes=origin"]
            .map(String::from)
            .to_vec()
    };
    let mut args = vec!["rev-list"];
    args.extend(range.iter().map(String::as_str));
    // A warning among the commits would be taken for one.
    let run = run_limited_with(git(project, &args), None, QUICK_LIMIT, false);
    if !run.ok {
        return Err("git could not list the commits to push".to_string());
    }
    Ok(run.output.split_whitespace().map(String::from).collect())
}

/// `git push origin HEAD:refs/heads/<branch>`: a plain push, never forced, so
/// one that would drop someone else's commit fails, and never with tags, which
/// can start a release, whatever the person's git settings say. Refused before git runs for
/// the trunk, a detached HEAD, and any branch but the one checked out.
pub fn git_push(project: &Path, branch: &str) -> ToolRun {
    let refused = |output: String| ToolRun {
        ok: false,
        code: None,
        output,
    };
    if crate::loop_driver::is_trunk(branch) {
        return refused(format!("{PUSH_REFUSED}: the loop never pushes {branch}"));
    }
    match git_branch(project) {
        Ok(Some(now)) if now == branch => {}
        Ok(Some(now)) => {
            return refused(format!(
                "{PUSH_REFUSED}: the project is on {now} now, not {branch}"
            ))
        }
        Ok(None) => return refused(format!("{PUSH_REFUSED}: HEAD is detached")),
        Err(e) => return refused(format!("{PUSH_REFUSED}: {e}")),
    }
    let target = format!("HEAD:refs/heads/{branch}");
    run_limited(
        git_remote(project, &["push", "--no-follow-tags", "origin", &target]),
        None,
        CHECK_LIMIT,
    )
}

/// How a push `git_push` would not even try begins.
pub const PUSH_REFUSED: &str = "not pushed";

/// Whether `path` has a staged change.
pub fn git_has_staged(project: &Path, path: &Path) -> bool {
    let mut cmd = git(project, &["diff", "--cached", "--quiet", "--"]);
    cmd.arg(path);
    run_limited(cmd, None, QUICK_LIMIT).code == Some(1)
}

/// `git_commit_with` for exactly `paths`: anything else in the index stays
/// there, staged and not committed. A hook of such a commit stages into an
/// index of its own, so the real one needs no board taken out.
pub fn git_commit_only(project: &Path, message: &str, paths: &[&Path], limit: Duration) -> ToolRun {
    let mut cmd = git(project, &["commit", "-F", "-", "--only", "--"]);
    cmd.args(paths);
    commit_without_boards(project, cmd, message, limit)
}

/// Take exactly `paths` out of the index again; everything else staged stays.
pub fn git_unstage_paths(project: &Path, paths: &[&Path]) -> ToolRun {
    let mut cmd = git(project, &["reset", "-q", "--"]);
    cmd.args(paths);
    run_limited(cmd, None, QUICK_LIMIT)
}

/// What a host tool's answer may reach: a run's jobs list every step.
const HOST_OUTPUT_LIMIT: usize = 8 * 1024 * 1024;

/// How the answer of a host tool that is not there ends.
pub const NOT_INSTALLED: &str = "is not installed or not on PATH";

/// One call of a host's command line tool: `args` (already filled) as they are,
/// no shell, in the project folder.
pub fn host_run(project: &Path, entry: &HostEntry, args: &[String], limit: Duration) -> ToolRun {
    let mut cmd = Command::new(&entry.program);
    cmd.args(args).current_dir(project);
    cmd.envs(entry.env.iter().map(|(name, value)| (name, value)));
    match run_started(cmd, None, limit, true, Keep::Tail(HOST_OUTPUT_LIMIT)) {
        Ok((run, _, _)) => run,
        Err(e) => ToolRun {
            ok: false,
            code: None,
            output: if e.kind() == std::io::ErrorKind::NotFound {
                format!("{} {NOT_INSTALLED}", entry.program)
            } else {
                format!("could not start: {e}")
            },
        },
    }
}

/// The paths `git status --porcelain=v1 -z` lists (a rename as both its names).
pub fn git_status_porcelain(project: &Path) -> Result<Vec<String>, String> {
    Ok(git_changed(project)?
        .into_iter()
        .map(|path| path.shown)
        .collect())
}

/// `git_status_porcelain` with each path kept as git wrote it, relative to the
/// repository's top folder: the list the loop stages from. Boards are never in
/// it (`board_files::is_board_path`): they are the person's to commit, so they
/// never make a tree unclean, never join a commit and never count as the
/// agent's work. A rename is a deletion and a new file, each judged by its own
/// name: a file moved into a boards folder is still a file deleted.
pub fn git_changed(project: &Path) -> Result<Vec<GitPath>, String> {
    let mut paths = git_changed_under(project, &["--no-renames"])?;
    paths.retain(|path| !board_files::is_board_path(&path.shown));
    Ok(paths)
}

/// The boards `git_changed` leaves out: every changed file in a boards folder.
pub fn git_changed_boards(project: &Path) -> Result<Vec<GitPath>, String> {
    git_changed_under(project, &["--", board_files::ONLY])
}

fn git_changed_under(project: &Path, more: &[&str]) -> Result<Vec<GitPath>, String> {
    let mut cmd = git(
        project,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    );
    cmd.args(more);
    let (run, cut, raw) = run_capped_bytes(
        // Untracked files are listed whatever `status.showUntrackedFiles`
        // says: with it at `no`, the agent's new files would miss the commit. `all` lists each file,
        // not a folder, so a folder that was untracked before the phase never hides or swallows files.
        cmd,
        None,
        QUICK_LIMIT,
        false,
        Keep::Head(STAGED_LIST_LIMIT),
    );
    if !run.ok {
        return Err(run.output.trim().to_string());
    }
    // A list cut short would name only some of the files: never stage from it.
    if cut {
        return Err(STAGED_TOO_LONG.to_string());
    }
    Ok(porcelain_paths(&raw))
}

/// Read `git status --porcelain=v1 -z`: NUL-separated records of `XY path`, no
/// quoting. A rename or copy record is followed by one more field, the old
/// path, which is skipped (the new path is the one listed).
pub fn parse_porcelain(text: &str) -> Vec<String> {
    porcelain_paths(text.as_bytes())
        .into_iter()
        .map(|path| path.shown)
        .collect()
}

/// `parse_porcelain` over the bytes git wrote. The two status letters and the
/// space are ASCII, so the path is whatever follows them.
fn porcelain_paths(bytes: &[u8]) -> Vec<GitPath> {
    let mut paths = Vec::new();
    let mut fields = bytes.split(|b| *b == 0);
    while let Some(record) = fields.next() {
        let [x, y, b' ', path @ ..] = record else {
            continue;
        };
        if path.is_empty() {
            continue;
        }
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            fields.next();
        }
        paths.push(GitPath {
            staged_gone: (x, y) == (&b'D', &b' '),
            ..GitPath::from_bytes(path)
        });
    }
    paths
}

/// `node console.mjs post --session <sid> --file -` with `patch` on stdin.
pub fn console_post(console_dir: &Path, sid: &str, patch: &serde_json::Value) -> ToolRun {
    let mut cmd = Command::new("node");
    cmd.arg(console_dir.join("console.mjs"))
        .args(["post", "--session", sid, "--file", "-"]);
    run_limited(cmd, Some(&patch.to_string()), QUICK_LIMIT)
}

/// `node console.mjs open --resume <sid> --no-open --workflow <workflow>`: the
/// console holding a session again after it went away, without a browser.
pub fn console_resume(console_dir: &Path, sid: &str, workflow: &str) -> ToolRun {
    run_limited(
        resume_command(console_dir, sid, workflow),
        None,
        QUICK_LIMIT,
    )
}

/// The command `console_resume` runs. A server it starts serves the app's
/// window, as one the console supervisor starts does: it allows the app's
/// frame (`app_origin()`, the origin a release window has) and reports
/// `inApp`, so the Loop boxes stay on. `console_env` sets what the server
/// reads and takes the agent's own variables off, so `open` announces nothing.
fn resume_command(console_dir: &Path, sid: &str, workflow: &str) -> Command {
    let mut cmd = Command::new("node");
    cmd.arg(console_dir.join("console.mjs")).args([
        "open",
        "--resume",
        sid,
        "--no-open",
        "--workflow",
        workflow,
    ]);
    crate::console_supervisor::console_env(&mut cmd, crate::console_supervisor::app_origin());
    cmd
}

/// The person's quick check through the platform shell, in `project`.
pub fn quick_check(project: &Path, command: &str, limit: Duration) -> ToolRun {
    let mut cmd;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd = Command::new("cmd");
        // Raw, so a quoted argument reaches cmd.exe as typed (the usual
        // argument quoting would turn each quote into a backslash-quote).
        cmd.arg("/C").raw_arg(command);
    }
    #[cfg(not(windows))]
    {
        cmd = Command::new("sh");
        cmd.args(["-c", command]);
    }
    cmd.current_dir(project);
    run_limited(cmd, None, limit)
}

fn parse_json_object(run: &ToolRun) -> Result<serde_json::Value, String> {
    let text = run.output.trim();
    // Stderr shares the output: take the first line that starts the object.
    let start = text.find('{').unwrap_or(0);
    // Only the first value counts: stderr lines may trail the object.
    let first = serde_json::Deserializer::from_str(&text[start..])
        .into_iter::<serde_json::Value>()
        .next();
    match first {
        Some(Ok(value)) if value.is_object() => Ok(value),
        _ => Err(if text.is_empty() {
            "the tool printed nothing".to_string()
        } else {
            text.to_string()
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board_files::tests::{commit_everything, empty_repo, write};
    use crate::loop_driver::tests::{git_in, git_ready};

    #[test]
    fn a_loop_resume_starts_a_console_that_serves_the_app_window() {
        let cmd = resume_command(Path::new("console"), "sid-1", "implement");
        let env: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        let get = |name: &str| {
            env.iter()
                .find(|(k, _)| k == name)
                .and_then(|(_, v)| v.clone())
        };
        assert_eq!(get("PLAN2CODE_APP_SERVER").as_deref(), Some("1"));
        assert_eq!(
            get("PLAN2CODE_EMBED_ORIGIN").as_deref(),
            Some(crate::console_supervisor::app_origin())
        );
        // Never the agent's signal: that would announce and adopt a session.
        assert_eq!(get("PLAN2CODE_IN_APP"), None);
        let args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            &args[1..],
            [
                "open",
                "--resume",
                "sid-1",
                "--no-open",
                "--workflow",
                "implement"
            ]
        );
    }

    #[test]
    fn a_capped_run_keeps_the_part_asked_for_and_says_when_output_was_cut() {
        if Command::new("node").arg("--version").output().is_err() {
            assert!(std::env::var_os("CI").is_none(), "node is not on PATH");
            return;
        }
        fn run(keep: Keep, text: &str) -> (ToolRun, bool) {
            let mut cmd = Command::new("node");
            cmd.args(["-e", &format!("process.stdout.write('{text}')")]);
            run_capped(cmd, None, QUICK_LIMIT, false, keep)
        }
        let (tail, tail_cut) = run(Keep::Tail(4), "aaaabbbb");
        assert!(tail.ok);
        assert_eq!(tail.output, "bbbb");
        assert!(!tail_cut, "a tail keeper never reports a cut");
        let (head, head_cut) = run(Keep::Head(4), "aaaabbbb");
        assert_eq!(head.output, "aaaa");
        assert!(head_cut);
        let (whole, whole_cut) = run(Keep::Head(8), "aaaabbbb");
        assert_eq!(whole.output, "aaaabbbb");
        assert!(!whole_cut);
    }

    #[test]
    fn a_staged_list_over_the_cap_is_refused_not_checked_in_part() {
        if Command::new("git").arg("--version").output().is_err() {
            assert!(std::env::var_os("CI").is_none(), "git is not on PATH");
            return;
        }
        let repo =
            std::env::temp_dir().join(format!("plan2code-staged-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        let git_in = |args: &[&str]| {
            let status = Command::new("git")
                .args(args)
                .current_dir(&repo)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        git_in(&["init", "-q"]);
        for name in [".env", "a.txt", "b.txt"] {
            std::fs::write(repo.join(name), "x").unwrap();
        }
        git_in(&["add", "-A"]);
        // A cap below the list's size: refused, never a list missing its first names.
        assert_eq!(
            git_staged_capped(&repo, 8),
            Err(STAGED_TOO_LONG.to_string())
        );
        let all: Vec<String> = git_staged_capped(&repo, 1024)
            .unwrap()
            .into_iter()
            .map(|path| path.shown)
            .collect();
        assert_eq!(all, [".env", "a.txt", "b.txt"]);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn the_full_head_hash_starts_with_the_short_one() {
        if Command::new("git").arg("--version").output().is_err() {
            assert!(std::env::var_os("CI").is_none(), "git is not on PATH");
            return;
        }
        let repo = std::env::temp_dir().join(format!("plan2code-head-full-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        let git_in = |args: &[&str]| {
            let status = Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
                .args(args)
                .current_dir(&repo)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        git_in(&["init", "-q"]);
        assert!(git_head_full(&repo).is_err(), "no commit yet");
        std::fs::write(repo.join("a.txt"), "x").unwrap();
        git_in(&["add", "-A"]);
        git_in(&["commit", "-q", "--no-gpg-sign", "-m", "first"]);
        let full = git_head_full(&repo).unwrap();
        let short = git_head_short(&repo).unwrap();
        assert!(full.starts_with(&short), "{full} / {short}");
        assert!(matches!(full.len(), 40 | 64));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn the_commit_message_is_read_from_the_scripts_output_without_a_shell() {
        let ok = r#"{"ok":true,"subject":"Add it","message":"Add it\n\nAI Assisted"}"#;
        assert_eq!(parse_commit_msg(ok).unwrap(), "Add it\n\nAI Assisted");
        // Stderr noise before the object does not matter.
        let noisy = format!("warning: something\n{ok}\n");
        assert_eq!(parse_commit_msg(&noisy).unwrap(), "Add it\n\nAI Assisted");
        assert_eq!(
            parse_commit_msg(r#"{"ok":false,"error":"subject too long"}"#).unwrap_err(),
            "subject too long"
        );
        assert_eq!(
            parse_commit_msg(r#"{"ok":false,"message":"no subject"}"#).unwrap_err(),
            "no subject"
        );
        assert_eq!(
            parse_commit_msg("not json at all\n").unwrap_err(),
            "not json at all"
        );
        assert!(parse_commit_msg("").is_err());
    }

    #[test]
    fn a_refusal_as_the_script_really_prints_it_reads_as_its_message() {
        let real = "{\n  \"ok\": false,\n  \"error\": \"unsafe-subject\",\n  \"message\": \"The subject has a double quote.\",\n  \"next\": \"Rephrase.\"\n}\nerror: The subject has a double quote.\nnext: Rephrase.\n";
        assert_eq!(
            parse_commit_msg(real).unwrap_err(),
            "The subject has a double quote."
        );
        // ok without a message is still an error, never an empty commit.
        assert!(parse_commit_msg(r#"{"ok":true}"#).is_err());
    }

    #[test]
    fn the_kept_output_is_the_tail() {
        let mut buf = Vec::new();
        append_tail(&mut buf, b"0123456789", 6);
        append_tail(&mut buf, b"AB", 6);
        assert_eq!(buf, b"6789AB");
    }

    #[test]
    fn porcelain_lists_paths_and_the_new_name_of_a_rename() {
        let text = " M src/a.rs\0?? new file.txt\0R  new.rs\0old.rs\0A  \"quoted\".txt\0";
        assert_eq!(
            parse_porcelain(text),
            vec!["src/a.rs", "new file.txt", "new.rs", "\"quoted\".txt"]
        );
        assert!(parse_porcelain("").is_empty());
    }

    #[test]
    fn a_renames_old_path_is_never_read_as_a_record() {
        // The old path could look like a record; it is skipped by position.
        let text = "R  new.rs\0 M fake.rs\0 M real.rs\0";
        assert_eq!(parse_porcelain(text), vec!["new.rs", "real.rs"]);
        // A work-tree rename (intent-to-add) carries the old path too.
        assert_eq!(parse_porcelain(" R new.rs\0 M fake.rs\0"), vec!["new.rs"]);
    }

    #[test]
    fn staged_names_are_split_on_nul() {
        let shown: Vec<String> = split_nul(b"a b.txt\0dir/c.rs\0")
            .into_iter()
            .map(|path| path.shown)
            .collect();
        assert_eq!(shown, vec!["a b.txt", "dir/c.rs"]);
        assert!(split_nul(b"").is_empty());
    }

    #[test]
    fn a_name_that_is_not_utf8_keeps_its_bytes() {
        let names = split_nul(b"caf\xe9.bin\0ok.txt\0");
        assert_eq!(names[0].bytes, b"caf\xe9.bin");
        assert_eq!(names[0].shown, "caf\u{fffd}.bin");
        // The porcelain reader keeps the bytes too, and still skips a rename's old path.
        let paths = porcelain_paths(b"?? caf\xe9.bin\0R  new.rs\0old.rs\0");
        let bytes: Vec<&[u8]> = paths.iter().map(|path| &path.bytes[..]).collect();
        assert_eq!(bytes, vec![&b"caf\xe9.bin"[..], &b"new.rs"[..]]);
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let file = names[0].under(Path::new("/top"));
            assert_eq!(file.as_os_str().as_bytes(), b"/top/caf\xe9.bin");
        }
    }

    #[test]
    fn a_call_that_outlives_its_limit_is_stopped_and_says_so() {
        #[cfg(windows)]
        let cmd = {
            let mut c = Command::new("ping");
            c.args(["-n", "30", "127.0.0.1"]);
            c
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut c = Command::new("sleep");
            c.arg("30");
            c
        };
        let run = run_limited(cmd, None, Duration::from_millis(300));
        assert!(!run.ok);
        assert!(run.output.ends_with("(stopped after 1 second)"));
    }

    #[test]
    fn stdin_reaches_the_child_and_its_output_is_kept() {
        #[cfg(windows)]
        let cmd = {
            let mut c = Command::new("findstr");
            c.arg("x*");
            c
        };
        #[cfg(not(windows))]
        let cmd = Command::new("cat");
        let run = run_limited(cmd, Some("hello loop\n"), Duration::from_secs(10));
        assert!(run.ok, "{}", run.output);
        assert!(run.output.contains("hello loop"));
    }

    #[test]
    fn the_first_json_object_in_mixed_output_is_parsed() {
        let run = ToolRun {
            ok: true,
            code: Some(0),
            output: "warning: noise\n{\"ok\":true,\"n\":1}\n".to_string(),
        };
        assert_eq!(parse_json_object(&run).unwrap()["n"], 1);
    }

    const KEPT: &str = ".plan2code/boards/kept.canvas";
    const NEW: &str = ".plan2code/boards/new.canvas";
    const GONE: &str = ".plan2code/boards/gone.canvas";

    /// A script git runs: a hook, or a signing program.
    fn script(repo: &Path, path: &str, body: &str) {
        write(repo, path, &format!("#!/bin/sh\n{body}\n"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let all = std::fs::Permissions::from_mode(0o755);
            std::fs::set_permissions(repo.join(path), all).unwrap();
        }
    }

    fn files_of(repo: &Path, commit: &str) -> String {
        let args = ["show", "--name-only", "--no-renames", "--format=", commit];
        git_in(repo, &args)
    }

    #[test]
    fn a_board_a_hook_stages_is_not_in_the_commit_and_the_rest_of_it_is() {
        if !git_ready("hook boards") {
            return;
        }
        // `only`: the commit of named files, with the real index left alone.
        for (name, inside, only) in [
            ("hook-top", "", false),
            ("hook-subfolder", "apps/web/", false),
            ("hook-only", "", true),
        ] {
            let repo = empty_repo(name);
            let project = repo.join(inside);
            let at = |path: &str| format!("{inside}{path}");
            write(&project, KEPT, "was\n");
            write(&project, GONE, "was\n");
            write(&project, "a.txt", "a\n");
            commit_everything(&repo, "First");
            let before = git_in(&repo, &["rev-parse", "HEAD"]);
            git_in(&repo, &["config", "author.name", "Ana Müller"]);
            git_in(&repo, &["config", "author.email", "ana@example.com"]);
            // Each hook notes that it ran. The commit is then a second old, so
            // a copy made with the time of now would show.
            let ran = ">> .git/ran";
            let formats = format!("echo pre {ran}; echo x > formatted.txt; git add -A");
            script(&repo, ".git/hooks/pre-commit", &formats);
            let ticket = format!("echo msg {ran}; echo 'Ticket: 1' >> \"$1\"");
            script(&repo, ".git/hooks/commit-msg", &ticket);
            let late = format!("echo post {ran}; sleep 1");
            script(&repo, ".git/hooks/post-commit", &late);
            write(&project, KEPT, "edited\n");
            write(&project, NEW, "new\n");
            std::fs::remove_file(project.join(GONE)).unwrap();
            write(&project, "a.txt", "b\n");
            git_in(&project, &["add", "a.txt"]);
            let message = "Work\n\nAI Assisted";
            let done = if only {
                git_commit_only(&project, message, &[Path::new("a.txt")], QUICK_LIMIT)
            } else {
                git_commit_with(&project, message, QUICK_LIMIT)
            };
            assert!(done.ok, "{name}: {}", done.output);

            let mut held = [at("a.txt"), "formatted.txt".to_string()];
            held.sort();
            assert_eq!(files_of(&repo, "HEAD"), held.join("\n"), "{name}");
            assert_eq!(git_in(&repo, &["rev-parse", "HEAD^"]), before, "{name}");
            let ran = std::fs::read_to_string(repo.join(".git/ran")).unwrap();
            assert_eq!(ran, "pre\nmsg\npost\n", "{name}: each hook ran once");
            // The same author, date and message as the commit git made.
            let said =
                |commit: &str| git_in(&repo, &["log", "-1", "--format=%an|%ae|%ad|%B", commit]);
            assert_eq!(said("HEAD"), said("HEAD@{1}"), "{name}");
            assert!(said("HEAD").starts_with("Ana Müller|ana@example.com|"));
            assert!(said("HEAD").contains("Ticket: 1"), "{name}");
            // The boards: as they were in HEAD and on disk, and not staged.
            for (path, held, disk) in [
                (KEPT, Some("was"), Some("edited\n")),
                (GONE, Some("was"), None),
                (NEW, None, Some("new\n")),
            ] {
                let in_head = git_in(&repo, &["ls-tree", "--name-only", "HEAD", &at(path)]);
                assert_eq!(!in_head.is_empty(), held.is_some(), "{name}: {path}");
                if let Some(text) = held {
                    let object = format!("HEAD:{}", at(path));
                    assert_eq!(git_in(&repo, &["show", &object]), text, "{name}");
                }
                let now = std::fs::read_to_string(project.join(path)).ok();
                assert_eq!(now.as_deref(), disk, "{name}: {path}");
            }
            let staged = ["diff", "--cached", "--name-only", "--", board_files::ONLY];
            assert_eq!(git_in(&repo, &staged), "", "{name}");
            let _ = std::fs::remove_dir_all(&repo);
        }
    }

    #[test]
    fn a_first_commit_holds_no_board_a_hook_staged() {
        if !git_ready("hook boards, first commit") {
            return;
        }
        let repo = empty_repo("hook-first");
        script(&repo, ".git/hooks/pre-commit", "git add -A");
        write(&repo, "a.txt", "a\n");
        write(&repo, NEW, "new\n");
        git_in(&repo, &["add", "a.txt"]);
        let done = git_commit(&repo, "First");
        assert!(done.ok, "{}", done.output);
        assert_eq!(
            git_in(&repo, &["ls-tree", "-r", "--name-only", "HEAD"]),
            "a.txt"
        );
        assert_eq!(git_in(&repo, &["rev-list", "--count", "HEAD"]), "1");
        let status = ["status", "--porcelain", "-uall"];
        assert_eq!(git_in(&repo, &status), format!("?? {NEW}"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_commit_that_would_hold_only_a_hooks_board_is_taken_back() {
        if !git_ready("hook boards only") {
            return;
        }
        let repo = empty_repo("hook-board-only");
        // The hook puts the one staged file back and stages a board.
        let hook = "git rm -q --cached a.txt; git add .plan2code";
        script(&repo, ".git/hooks/pre-commit", hook);
        let status = ["status", "--porcelain", "-uall"];
        let try_once = || {
            write(&repo, NEW, "new\n");
            write(&repo, "a.txt", "a\n");
            git_in(&repo, &["add", "a.txt"]);
            let done = git_commit(&repo, "Nothing of it");
            assert!(!done.ok);
            assert!(done.output.contains("nothing else to commit"), "{done:?}");
            assert_eq!(git_in(&repo, &status), format!("?? {NEW}\n?? a.txt"));
        };
        // Before a first commit, and after one.
        try_once();
        assert_eq!(git_head_now(&repo), Ok(None));
        git_in(
            &repo,
            &[
                "commit",
                "-q",
                "--no-verify",
                "--allow-empty",
                "-m",
                "First",
            ],
        );
        let before = git_head_now(&repo);
        try_once();
        assert_eq!(git_head_now(&repo), before);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_cleaned_commit_is_signed_again_or_taken_back_with_the_work_kept() {
        if !git_ready("hook boards, signed") {
            return;
        }
        let repo = empty_repo("hook-signed");
        write(&repo, "a.txt", "a\n");
        commit_everything(&repo, "First");
        let before = git_in(&repo, &["rev-parse", "HEAD"]);
        script(&repo, ".git/hooks/pre-commit", "git add -A");
        // Signs as often as `.git/left` has lines.
        let sign = "cat > /dev/null; left=.git/left\n[ -s $left ] || { echo 'no key' >&2; exit 1; }\nsed -i.old 1d $left\necho '[GNUPG:] SIG_CREATED ' >&2\necho '-----BEGIN PGP SIGNATURE-----'\necho made-up\necho '-----END PGP SIGNATURE-----'";
        script(&repo, ".git/sign.sh", sign);
        let program = repo.join(".git/sign.sh");
        let program = program.to_string_lossy().replace('\\', "/");
        git_in(&repo, &["config", "gpg.program", &program]);
        git_in(&repo, &["config", "commit.gpgsign", "true"]);
        git_in(&repo, &["config", "user.signingkey", "test"]);
        write(&repo, "a.txt", "b\n");
        write(&repo, NEW, "new\n");
        git_in(&repo, &["add", "a.txt"]);

        // The second signature fails: the commit git made does not stay.
        write(&repo, ".git/left", "1\n");
        let done = git_commit(&repo, "Work");
        assert!(!done.ok);
        assert!(done.output.contains("was taken back"), "{}", done.output);
        assert_eq!(git_in(&repo, &["rev-parse", "HEAD"]), before);
        let status = ["status", "--porcelain", "-uall"];
        assert_eq!(git_in(&repo, &status), format!("M  a.txt\n?? {NEW}"));
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "b\n");

        write(&repo, ".git/left", "1\n2\n");
        let done = git_commit(&repo, "Work");
        assert!(done.ok, "{}", done.output);
        assert_eq!(files_of(&repo, "HEAD"), "a.txt");
        let raw = git_in(&repo, &["cat-file", "commit", "HEAD"]);
        assert!(raw.contains("made-up"), "still signed: {raw}");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn an_open_cherry_pick_or_revert_is_refused_by_its_name() {
        if !git_ready("open operations") {
            return;
        }
        let repo = empty_repo("open-operations");
        for text in ["1", "2", "3"] {
            write(&repo, "a.txt", &format!("{text}\n"));
            commit_everything(&repo, text);
        }
        // In a linked worktree git's files are not under `<worktree>/.git`.
        let linked = repo.join("linked");
        git_in(
            &repo,
            &["worktree", "add", "-q", "-b", "side", "linked", "HEAD~2"],
        );
        write(&linked, "a.txt", "other\n");
        git_in(&linked, &["commit", "-q", "-am", "Other"]);
        let tip = git_in(&repo, &["rev-parse", "HEAD"]);
        let older = git_in(&repo, &["rev-parse", "HEAD~1"]);
        let refused = |what: &str| {
            let line = format!("A {what} is still open. Finish it or abort it first.");
            assert_eq!(refuse_open_merge(&linked), Err(line));
            assert_eq!(refuse_open_merge(&repo), Ok(()), "only where it is open");
        };
        let conflict = |args: &[&str]| {
            let out = git(&linked, args).output().unwrap();
            assert!(!out.status.success(), "{args:?} stops at a conflict");
        };
        for what in ["cherry-pick", "revert"] {
            assert_eq!(refuse_open_merge(&linked), Ok(()));
            conflict(&[what, &tip]);
            refused(what);
            git_in(&linked, &[what, "--abort"]);
            // Two commits; the first one's conflict was settled by hand.
            conflict(&[what, &older, &tip]);
            refused(what);
            write(&linked, "a.txt", &format!("settled {what}\n"));
            git_in(&linked, &["commit", "-q", "-a", "-m", "Settled"]);
            assert!(git(
                &linked,
                &["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]
            )
            .output()
            .is_ok_and(|out| !out.status.success()));
            refused(what);
            git_in(&linked, &[what, "--quit"]);
        }
        for how in ["--merge", "--apply"] {
            conflict(&["rebase", how, &tip]);
            refused("rebase");
            // Some git versions leave this mark too: still no cherry-pick to abort.
            git_in(&linked, &["update-ref", "CHERRY_PICK_HEAD", &tip]);
            refused("rebase");
            git_in(&linked, &["update-ref", "-d", "CHERRY_PICK_HEAD"]);
            git_in(&linked, &["rebase", "--abort"]);
            assert_eq!(refuse_open_merge(&linked), Ok(()));
        }
        // No repository there, so nothing is open.
        assert_eq!(refuse_open_merge(&std::env::temp_dir()), Ok(()));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_rename_lists_both_of_its_names_but_a_boards() {
        if !git_ready("renames") {
            return;
        }
        let text = "one\ntwo\nthree\n";
        for (name, from, to, listed) in [
            ("rename-in", "a.txt", NEW, vec!["a.txt"]),
            ("rename-out", KEPT, "b.txt", vec!["b.txt"]),
            ("rename-plain", "a.txt", "b.txt", vec!["a.txt", "b.txt"]),
            ("rename-board", KEPT, NEW, vec![]),
        ] {
            let repo = empty_repo(name);
            write(&repo, from, text);
            write(&repo, ".plan2code/boards/other.txt", "other\n");
            commit_everything(&repo, "First");
            git_in(&repo, &["mv", from, to]);
            let mut changed = git_status_porcelain(&repo).unwrap();
            changed.sort();
            assert_eq!(changed, listed, "{name}");
            let _ = std::fs::remove_dir_all(&repo);
        }
    }
}
