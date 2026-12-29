//! Throwaway git folders for XSI's tests. Every git in the test process (the
//! fixture's and XSI's own) reads one made-up global setting file under a home
//! of its own and no system settings, so the person's git settings (line
//! endings, hooks, signing) never reach a test.

#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// The folder every fixture of this test process lives in. Its name holds a
/// space, so every path a test uses does.
pub fn base() -> &'static Path {
    static BASE: OnceLock<PathBuf> = OnceLock::new();
    BASE.get_or_init(|| {
        let base = std::env::temp_dir().join(format!("xsi fixture {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let home = base.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let config = home.join("gitconfig");
        std::fs::write(
            &config,
            "[user]\n\tname = XSI test\n\temail = xsi-test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n",
        )
        .unwrap();
        // Set once, before any fixture runs git.
        std::env::set_var("HOME", &home);
        std::env::set_var("USERPROFILE", &home);
        std::env::set_var("XDG_CONFIG_HOME", home.join(".config"));
        std::env::set_var("GIT_CONFIG_GLOBAL", &config);
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_SSH_COMMAND", "GIT_SSH"] {
            std::env::remove_var(name);
        }
        base
    })
}

/// A new empty folder under the base.
pub fn folder(tag: &str) -> PathBuf {
    let dir = base().join(tag);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Run git in `dir`; its stdout, trimmed. Panics when it fails.
pub fn git(dir: &Path, args: &[&str]) -> String {
    let out = try_git(dir, args);
    assert!(
        out.status.success(),
        "git {args:?} in {}: {}",
        dir.display(),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

pub fn try_git(dir: &Path, args: &[&str]) -> std::process::Output {
    base();
    Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("git runs")
}

/// A project: a git repository on `main` with one commit.
pub struct Repo {
    pub dir: PathBuf,
}

impl Repo {
    pub fn new(tag: &str) -> Repo {
        let dir = folder(&format!("{tag} project"));
        git(&dir, &["init", "-q", "-b", "main"]);
        let repo = Repo { dir };
        repo.write("README.md", "# A project\n");
        repo.commit("First commit");
        repo
    }

    pub fn write(&self, file: &str, text: &str) {
        write(&self.dir, file, text);
    }

    pub fn git(&self, args: &[&str]) -> String {
        git(&self.dir, args)
    }

    /// Commit everything; the new commit's id.
    pub fn commit(&self, message: &str) -> String {
        commit_all(&self.dir, message)
    }
}

pub fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

pub fn commit_all(dir: &Path, message: &str) -> String {
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", message]);
    git(dir, &["rev-parse", "HEAD"])
}

/// A bare repository to push to: a throwaway server.
pub fn server(tag: &str) -> PathBuf {
    let dir = folder(&format!("{tag} server.git"));
    git(&dir, &["init", "-q", "--bare"]);
    dir
}

/// A folder link (a junction) at `at` to the folder `points`: what any program
/// on Windows may make with no special rights.
#[cfg(windows)]
pub fn junction(points: &Path, at: &Path) {
    use std::os::windows::process::CommandExt;
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    let out = Command::new("cmd")
        .args(["/D", "/C"])
        .raw_arg(format!(
            "mklink /J \"{}\" \"{}\"",
            at.display().to_string().replace('/', "\\"),
            points.display().to_string().replace('/', "\\")
        ))
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}
