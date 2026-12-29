//! The mark a running loop leaves for XSI (FR-16): while an Implementation
//! Loop or a Review Loop runs, a file `loop-running-<process id>-<number>.lock`
//! sits in the console home with an exclusive lock on it, and a
//! `loop-running-<...>.txt` beside it names the project folder, git's common
//! folder for it and the kind of loop. The text is in a second file because on
//! Windows a locked file cannot be read by another program.
//!
//! A mark counts only while its lock is held: a program that ended, however it
//! ended, let go of its lock, so a mark it left behind is ignored and removed by
//! the next reader ([`held_marks`]). Nothing here ever blocks or stops a loop:
//! every failure is one log line and no mark.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};

use crate::log;

const PREFIX: &str = "loop-running-";
/// How long a git call for the common folder may take.
const GIT_TIMEOUT: Duration = Duration::from_secs(2);
/// A mark younger than this whose lock is free may be one being made right
/// now (made, not yet locked): a reader leaves it alone.
const YOUNG: Duration = Duration::from_secs(10);
/// Tries at the lock while a reader holds it for a moment.
const LOCK_TRIES: u32 = 20;

static NEXT: AtomicU32 = AtomicU32::new(1);

/// Which loop left a mark.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MarkKind {
    Implementation,
    Review,
}

/// What a held mark says.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkInfo {
    pub project: PathBuf,
    pub common_dir: PathBuf,
    pub kind: MarkKind,
    pub pid: u32,
}

/// A mark this program holds. Dropping it removes both files.
#[derive(Debug)]
pub struct LoopMark {
    // Held open: the lock lasts as long as the handle.
    file: Option<File>,
    lock_path: PathBuf,
    text_path: PathBuf,
}

impl LoopMark {
    /// Leave a mark for `project` in the console home. `None` (and one log
    /// line) when there is no home or anything fails.
    pub fn take(project: &Path, kind: MarkKind) -> Option<LoopMark> {
        let Some(home) = crate::session_reader::console_home() else {
            log::line("plan2code: no loop mark: no console home");
            return None;
        };
        LoopMark::take_in(&home, project, kind)
    }

    /// [`LoopMark::take`] in a given console home. Marks left there by a
    /// program that is gone are swept first, so they never pile up on a
    /// computer without XSI (Cleanup keeps every mark's name).
    pub fn take_in(home: &Path, project: &Path, kind: MarkKind) -> Option<LoopMark> {
        let _ = held_marks(home);
        match make(home, project, kind) {
            Ok(mark) => Some(mark),
            Err(why) => {
                log::line(&format!("plan2code: no loop mark: {why}"));
                None
            }
        }
    }

    /// The lock file's path.
    pub fn path(&self) -> &Path {
        &self.lock_path
    }
}

impl Drop for LoopMark {
    fn drop(&mut self) {
        // The text first: a reader that finds the lock still held but no text
        // skips the mark, and one that finds the text alone removes it.
        let _ = fs::remove_file(&self.text_path);
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
            drop(file);
        }
        let _ = fs::remove_file(&self.lock_path);
    }
}

fn make(home: &Path, project: &Path, kind: MarkKind) -> Result<LoopMark, String> {
    let project = fs::canonicalize(project).map_err(|e| format!("{}: {e}", project.display()))?;
    let common_dir = common_dir(&project)
        .ok_or_else(|| format!("git's common folder for {} is not known", project.display()))?;
    fs::create_dir_all(home).map_err(|e| format!("{}: {e}", home.display()))?;
    let info = MarkInfo {
        project,
        common_dir,
        kind,
        pid: std::process::id(),
    };
    let text = serde_json::to_string(&info).map_err(|e| e.to_string())?;
    let mut last = String::new();
    // A number another program of the same id left (an id the OS gave again) is
    // skipped.
    for _ in 0..8 {
        let stem = format!(
            "{PREFIX}{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        );
        let lock_path = home.join(format!("{stem}.lock"));
        let text_path = home.join(format!("{stem}.txt"));
        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", lock_path.display())),
        };
        let mut mark = LoopMark {
            file: None,
            lock_path,
            text_path,
        };
        lock_soon(&file).map_err(|e| format!("{}: {e}", mark.lock_path.display()))?;
        // A reader that removed the file between its making and its lock leaves
        // this handle on nothing: make another.
        if !same_file(&file, &mark.lock_path) {
            let _ = file.unlock();
            last = "the mark was taken away while it was made".to_string();
            continue;
        }
        mark.file = Some(file);
        write_text(&mark.text_path, &text)
            .map_err(|e| format!("{}: {e}", mark.text_path.display()))?;
        return Ok(mark);
    }
    Err(if last.is_empty() {
        "no free mark name".to_string()
    } else {
        last
    })
}

// Try the lock a few times: a reader may hold it for a moment while it looks.
fn lock_soon(file: &File) -> std::io::Result<()> {
    for _ in 0..LOCK_TRIES {
        match file.try_lock() {
            Ok(()) => return Ok(()),
            Err(TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(10)),
            Err(TryLockError::Error(e)) => return Err(e),
        }
    }
    Err(std::io::Error::other("the lock stayed taken"))
}

#[cfg(unix)]
fn same_file(file: &File, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (file.metadata(), fs::metadata(path)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

// Elsewhere a removed name is gone at once (or pending delete, which reads as
// missing), and the young grace keeps readers away meanwhile.
#[cfg(not(unix))]
fn same_file(_file: &File, path: &Path) -> bool {
    path.exists()
}

// Through a temporary file, so a reader never sees half of it.
fn write_text(path: &Path, text: &str) -> std::io::Result<()> {
    let temp = path.with_extension("txt.tmp");
    let _ = fs::remove_file(&temp);
    File::create(&temp)?.write_all(text.as_bytes())?;
    fs::rename(&temp, path)
}

fn older_than(path: &Path, age: Duration) -> bool {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|at| SystemTime::now().duration_since(at).ok())
        .is_some_and(|since| since >= age)
}

/// Every mark held now under `console_home`. A mark whose lock is free was left
/// by a program that is gone: it is ignored and removed. Never blocks: a lock is
/// only ever tried.
pub fn held_marks(console_home: &Path) -> Vec<MarkInfo> {
    let Ok(entries) = fs::read_dir(console_home) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| name.starts_with(PREFIX))
        .collect();
    names.sort();
    let mut held = Vec::new();
    for name in &names {
        if let Some(stem) = name.strip_suffix(".txt") {
            // A text whose lock is gone is left over.
            let lock = console_home.join(format!("{stem}.lock"));
            let text = console_home.join(name);
            if !lock.exists() && older_than(&text, YOUNG) {
                let _ = fs::remove_file(&text);
            }
            continue;
        }
        let Some(stem) = name.strip_suffix(".lock") else {
            continue;
        };
        let lock = console_home.join(name);
        let text = console_home.join(format!("{stem}.txt"));
        let Ok(file) = OpenOptions::new().read(true).write(true).open(&lock) else {
            continue;
        };
        match file.try_lock() {
            Err(TryLockError::WouldBlock) => {
                if let Some(info) = read_info(&text) {
                    held.push(info);
                }
            }
            Ok(()) => {
                let _ = file.unlock();
                drop(file);
                // Free: its program is gone, unless it is being made right now.
                if older_than(&lock, YOUNG) {
                    let _ = fs::remove_file(&text);
                    let _ = fs::remove_file(&lock);
                }
            }
            Err(TryLockError::Error(_)) => {}
        }
    }
    held
}

fn read_info(text: &Path) -> Option<MarkInfo> {
    let mut body = String::new();
    File::open(text).ok()?.read_to_string(&mut body).ok()?;
    serde_json::from_str(&body).ok()
}

/// Git's common folder for `folder` (the main repository's `.git` for a
/// worktree too), made absolute and canonical. `None` when git cannot say
/// within two seconds.
pub fn common_dir(folder: &Path) -> Option<PathBuf> {
    common_dir_within(folder, GIT_TIMEOUT)
}

/// [`common_dir`] with at most `limit` for git.
pub fn common_dir_within(folder: &Path, limit: Duration) -> Option<PathBuf> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(folder)
        .args(["rev-parse", "--git-common-dir"])
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().ok()?;
    let mut out = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = out.read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait().ok()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        thread::sleep(Duration::from_millis(10));
    };
    let bytes = reader.join().ok()?;
    if !status.success() {
        return None;
    }
    let said = String::from_utf8(bytes).ok()?;
    let said = said.trim();
    if said.is_empty() {
        return None;
    }
    let dir = Path::new(said);
    let dir = if dir.is_absolute() {
        dir.to_path_buf()
    } else {
        folder.join(dir)
    };
    fs::canonicalize(dir).ok()
}

/// Whether two canonical folders are the same place (case aside on Windows
/// and macOS, whose usual file systems ignore it).
pub fn same_place(a: &Path, b: &Path) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git_ok() -> bool {
        if Command::new("git").arg("--version").output().is_err() {
            assert!(std::env::var_os("CI").is_none(), "git is not on PATH");
            return false;
        }
        true
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "plan2code-mark-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git_in(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    /// A repository with one commit, so a worktree can be added.
    fn repo(root: &Path) -> PathBuf {
        let repo = root.join("project");
        fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q"]);
        git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "first"]);
        repo
    }

    fn marks_in(home: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(home)
            .map(|d| {
                d.filter_map(|e| e.ok())
                    .filter_map(|e| e.file_name().into_string().ok())
                    .filter(|n| n.starts_with(PREFIX))
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    fn age(path: &Path) {
        let file = OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(3600))
            .unwrap();
    }

    #[test]
    fn a_mark_is_held_while_it_lives_and_gone_after() {
        if !git_ok() {
            return;
        }
        let root = scratch("lives");
        let project = repo(&root);
        let home = root.join("console");
        let mark = LoopMark::take_in(&home, &project, MarkKind::Implementation).unwrap();
        assert_eq!(marks_in(&home).len(), 2, "the lock and its text");
        let held = held_marks(&home);
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].kind, MarkKind::Implementation);
        assert_eq!(held[0].pid, std::process::id());
        assert!(same_place(
            &held[0].project,
            &fs::canonicalize(&project).unwrap()
        ));
        assert!(same_place(
            &held[0].common_dir,
            &fs::canonicalize(project.join(".git")).unwrap()
        ));
        // Looking again changes nothing: a held mark is never removed.
        assert_eq!(held_marks(&home).len(), 1);
        drop(mark);
        assert!(marks_in(&home).is_empty(), "both files go with it");
        assert!(held_marks(&home).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn two_marks_at_once_both_count() {
        if !git_ok() {
            return;
        }
        let root = scratch("two");
        let project = repo(&root);
        let home = root.join("console");
        let a = LoopMark::take_in(&home, &project, MarkKind::Implementation).unwrap();
        let b = LoopMark::take_in(&home, &project, MarkKind::Review).unwrap();
        assert_ne!(a.path(), b.path());
        let kinds: Vec<MarkKind> = held_marks(&home).into_iter().map(|m| m.kind).collect();
        assert_eq!(kinds.len(), 2);
        assert!(kinds.contains(&MarkKind::Implementation) && kinds.contains(&MarkKind::Review));
        drop(a);
        assert_eq!(held_marks(&home).len(), 1);
        drop(b);
        assert!(held_marks(&home).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_worktree_names_the_same_common_folder() {
        if !git_ok() {
            return;
        }
        let root = scratch("worktree");
        let project = repo(&root);
        let tree = root.join("tree");
        git_in(&project, &["worktree", "add", "-q", tree.to_str().unwrap()]);
        let main = common_dir(&project).unwrap();
        let other = common_dir(&tree).unwrap();
        assert!(same_place(&main, &other), "{main:?} and {other:?}");
        let home = root.join("console");
        let _mark = LoopMark::take_in(&home, &tree, MarkKind::Review).unwrap();
        let held = held_marks(&home);
        assert!(same_place(&held[0].common_dir, &main));
        assert!(!same_place(
            &held[0].project,
            &fs::canonicalize(&project).unwrap()
        ));
        drop(_mark);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_mark_left_unlocked_is_ignored_and_removed() {
        let home = scratch("left");
        // What a program that was killed leaves: the files, and no lock.
        let lock = home.join(format!("{PREFIX}999999-1.lock"));
        let text = home.join(format!("{PREFIX}999999-1.txt"));
        fs::write(&lock, "").unwrap();
        let info = MarkInfo {
            project: home.clone(),
            common_dir: home.clone(),
            kind: MarkKind::Implementation,
            pid: 999_999,
        };
        fs::write(&text, serde_json::to_string(&info).unwrap()).unwrap();
        // Just made: it may be a mark being taken, so it is left alone, but not counted.
        assert!(held_marks(&home).is_empty());
        assert_eq!(marks_in(&home).len(), 2);
        age(&lock);
        assert!(held_marks(&home).is_empty());
        assert!(marks_in(&home).is_empty(), "removed once it is old");
        // A text whose lock is gone goes too, once old.
        fs::write(&text, "{}").unwrap();
        age(&text);
        assert!(held_marks(&home).is_empty());
        assert!(marks_in(&home).is_empty());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn taking_a_mark_sweeps_the_ones_a_gone_program_left() {
        if !git_ok() {
            return;
        }
        let root = scratch("sweep");
        let project = repo(&root);
        let home = root.join("console");
        fs::create_dir_all(&home).unwrap();
        // What a crash left, long ago: no lock is held on it.
        let lock = home.join(format!("{PREFIX}999999-7.lock"));
        let text = home.join(format!("{PREFIX}999999-7.txt"));
        fs::write(&lock, "").unwrap();
        fs::write(&text, "{}").unwrap();
        age(&lock);
        let mark = LoopMark::take_in(&home, &project, MarkKind::Implementation).unwrap();
        assert!(
            !lock.exists() && !text.exists(),
            "the left-over mark is gone"
        );
        assert_eq!(marks_in(&home).len(), 2, "only the new mark's two files");
        drop(mark);
        assert!(marks_in(&home).is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    // The child half of the kill test: holds a mark until it is killed.
    #[test]
    fn hold_a_mark_until_killed() {
        let (Some(home), Some(project)) = (
            std::env::var_os("PLAN2CODE_MARK_CHILD_HOME"),
            std::env::var_os("PLAN2CODE_MARK_CHILD_PROJECT"),
        ) else {
            return;
        };
        let _mark = LoopMark::take_in(Path::new(&home), Path::new(&project), MarkKind::Review)
            .expect("the child's mark");
        loop {
            thread::sleep(Duration::from_secs(1));
        }
    }

    #[test]
    fn a_killed_programs_mark_is_ignored_and_removed() {
        if !git_ok() {
            return;
        }
        let root = scratch("killed");
        let project = repo(&root);
        let home = root.join("console");
        // Killed on the way out whatever happens, so a failed assertion never
        // leaves the child holding its mark.
        struct Child(std::process::Child);
        impl Drop for Child {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let mut child = Child(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "loop_mark::tests::hold_a_mark_until_killed",
                    "--nocapture",
                ])
                .env("PLAN2CODE_MARK_CHILD_HOME", &home)
                .env("PLAN2CODE_MARK_CHILD_PROJECT", &project)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let deadline = Instant::now() + Duration::from_secs(30);
        while held_marks(&home).is_empty() {
            assert!(Instant::now() < deadline, "the child never held its mark");
            thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(held_marks(&home)[0].pid, child.0.id());
        child.0.kill().unwrap();
        child.0.wait().unwrap();
        // The OS let go of the lock with the program; the files stay behind.
        let left = marks_in(&home);
        assert_eq!(left.len(), 2, "{left:?}");
        let lock = home.join(left.iter().find(|n| n.ends_with(".lock")).unwrap());
        age(&lock);
        assert!(held_marks(&home).is_empty(), "never counted");
        assert!(marks_in(&home).is_empty(), "and removed");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_home_that_cannot_be_written_gives_no_mark() {
        if !git_ok() {
            return;
        }
        let root = scratch("unwritable");
        let project = repo(&root);
        // A file where the folder should be: nothing can be made under it.
        let home = root.join("console");
        fs::write(&home, "not a folder").unwrap();
        assert!(LoopMark::take_in(&home, &project, MarkKind::Implementation).is_none());
        assert!(held_marks(&home).is_empty(), "and reading it never fails");
        // Not a repository: no common folder, no mark.
        let plain = root.join("plain");
        fs::create_dir_all(&plain).unwrap();
        let ok_home = root.join("console-ok");
        assert!(LoopMark::take_in(&ok_home, &plain, MarkKind::Review).is_none());
        let _ = fs::remove_dir_all(&root);
    }
}
