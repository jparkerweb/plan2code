//! The checks run when a project is added: each failure is one plain sentence
//! that says what to do.

use std::path::{Path, PathBuf};

use plan2code_app_lib::node_check::{check_node, NodeStatus};

use crate::git::{self, GitError};

/// The oldest git XSI works with: `merge-tree --merge-base` came in 2.40.
pub const MIN_GIT: (u32, u32) = (2, 40);
/// The branch XSI keeps its runs on.
pub const BRANCH: &str = "XSI";
/// Written when XSI makes or takes up its copy: this repository's `XSI` branch
/// is XSI's own, even after its copy is gone. The dot keeps it apart from the
/// per-project names under `refs/xsi/<project>/`, which never hold one.
pub const BRANCH_MARK: &str = "refs/xsi/branch.made";

/// What the checks found: an empty list means the project can be added.
pub fn check_project(folder: &Path, main_branch: &str, copies_folder: &Path) -> Vec<String> {
    let mut problems = Vec::new();
    match git::version() {
        Ok(found) if found >= MIN_GIT => {}
        Ok((major, minor)) => problems.push(format!(
            "Git {major}.{minor} is too old: XSI needs git {}.{} or later. {}",
            MIN_GIT.0,
            MIN_GIT.1,
            update_git_words()
        )),
        Err(GitError::NotStarted(_)) => {
            problems.push(format!("Git was not found. {}", update_git_words()));
            return problems;
        }
        Err(error) => problems.push(format!(
            "Git did not say its version ({error}). {}",
            update_git_words()
        )),
    }
    if let Some(problem) = node_problem(check_node()) {
        problems.push(problem);
    }
    if !folder.is_dir() {
        problems.push(format!(
            "{} is not a folder on this computer. Pick the project's folder again.",
            folder.display()
        ));
        return problems;
    }
    let top = match git::text(folder, &["rev-parse", "--show-toplevel"]) {
        Ok(top) => PathBuf::from(top),
        Err(_) => {
            problems.push(
                "This folder is not a git repository. Run `git init` in it and make a first commit, or pick another folder."
                    .into(),
            );
            return problems;
        }
    };
    if !same_folder(&top, folder) {
        problems.push(format!(
            "This folder is inside a git repository: pick its top folder, {}.",
            top.display()
        ));
        return problems;
    }
    if !git::yes(folder, &["rev-parse", "--verify", "-q", "HEAD^{commit}"]).unwrap_or(false) {
        problems
            .push("This repository has no commits yet. Make a first commit, then add it.".into());
        return problems;
    }
    let main_ref = format!("refs/heads/{main_branch}");
    let main_ok = !main_branch.trim().is_empty()
        && git::yes(
            folder,
            &[
                "rev-parse",
                "--verify",
                "-q",
                &format!("{main_ref}^{{commit}}"),
            ],
        )
        .unwrap_or(false);
    if !main_ok {
        problems.push(format!(
            "There is no branch named \"{main_branch}\" in this repository. Pick the branch XSI should start from."
        ));
    }
    if has_submodules(folder, main_ok.then_some(main_ref.as_str())) {
        problems.push(
            "This repository uses git submodules, which XSI does not support: one branch cannot hold an inner project's changes, and git calls its support for them in a second working copy incomplete."
                .into(),
        );
    }
    if git::text(folder, &["config", "--type=bool", "core.sparseCheckout"])
        .is_ok_and(|said| said == "true")
    {
        problems.push(
            "This repository uses git's sparse checkout, so only part of its files are on disk. XSI does not support that: its copy would miss the same files, and git refuses to commit new ones outside the chosen folders. Run `git sparse-checkout disable` in it, or pick a full clone."
                .into(),
        );
    }
    if let Some(name) = foreign_xsi_branch(folder, copies_folder) {
        problems.push(format!(
            "A branch named \"{name}\" already exists and XSI did not make it. Rename or delete it first (on Windows and macOS \"XSI\" and \"xsi\" are one name)."
        ));
    }
    problems
}

/// What to do about a missing or old git on this system.
pub fn update_git_words() -> &'static str {
    if cfg!(windows) {
        "Install the newest Git for Windows from git-scm.com, or run `winget upgrade Git.Git`, then try again."
    } else if cfg!(target_os = "macos") {
        "Run `brew upgrade git` (or install git from git-scm.com), then try again."
    } else {
        "Install a newer git from your system's package manager. Ubuntu 22.04 and Debian 12 ship an older one: add the git-core PPA (`sudo add-apt-repository ppa:git-core/ppa`) or Debian backports, then update git and try again."
    }
}

fn node_problem(status: NodeStatus) -> Option<String> {
    match status {
        NodeStatus::Ok(_) => None,
        NodeStatus::TooOld(version) => Some(format!(
            "Node {version} is too old: XSI needs Node 18 or later. Install the newest Node.js from nodejs.org, then try again."
        )),
        NodeStatus::Missing => Some(
            "Node.js was not found: XSI needs Node 18 or later. Install it from nodejs.org, then try again."
                .into(),
        ),
    }
}

/// Two names of one folder, whatever the case of the drive letter or a link
/// on the way.
pub fn same_folder(a: &Path, b: &Path) -> bool {
    let clean = |p: &Path| {
        let p = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let text = p.to_string_lossy().replace('\\', "/");
        let text = text.strip_prefix("//?/").unwrap_or(&text).to_string();
        let text = text.trim_end_matches('/').to_string();
        if cfg!(windows) || cfg!(target_os = "macos") {
            text.to_lowercase()
        } else {
            text
        }
    };
    clean(a) == clean(b)
}

/// Whether `.gitmodules` holds an entry, in the folder or on the main branch.
fn has_submodules(folder: &Path, main_ref: Option<&str>) -> bool {
    let entries = |args: &[&str]| {
        git::text(folder, args)
            .map(|said| !said.is_empty())
            .unwrap_or(false)
    };
    let file = folder.join(".gitmodules");
    let in_folder = file.is_file()
        && entries(&[
            "config",
            "--file",
            &file.to_string_lossy(),
            "--get-regexp",
            r"^submodule\.",
        ]);
    let on_main = main_ref.is_some_and(|main| {
        entries(&[
            "config",
            "--blob",
            &format!("{main}:.gitmodules"),
            "--get-regexp",
            r"^submodule\.",
        ])
    });
    in_folder || on_main
}

/// A branch called XSI in any case that is not the one XSI's own copy holds.
fn foreign_xsi_branch(folder: &Path, copies_folder: &Path) -> Option<String> {
    let out = git::git(
        folder,
        &["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
    )
    .ok()?;
    let names: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|name| name.eq_ignore_ascii_case(BRANCH))
        .map(str::to_string)
        .collect();
    let held = crate::project_copy::worktrees(folder)
        .into_iter()
        .find(|tree| tree.branch.as_deref() == Some(BRANCH))
        .is_some_and(|tree| inside(&tree.path, copies_folder));
    // A project removed and added again: its copy is gone, the mark stays.
    let ours =
        held || git::yes(folder, &["rev-parse", "--verify", "-q", BRANCH_MARK]).unwrap_or(false);
    names.into_iter().find(|name| !(ours && name == BRANCH))
}

/// Whether `path` sits in `folder`.
pub fn inside(path: &Path, folder: &Path) -> bool {
    let norm = |p: &Path| {
        let p = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let text = p.to_string_lossy().replace('\\', "/");
        let text = text.strip_prefix("//?/").unwrap_or(&text).to_string();
        if cfg!(windows) || cfg!(target_os = "macos") {
            text.to_lowercase()
        } else {
            text
        }
    };
    let (path, folder) = (norm(path), norm(folder));
    let folder = folder.trim_end_matches('/');
    path.len() > folder.len() && path.starts_with(folder) && path[folder.len()..].starts_with('/')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_problems_say_what_to_install() {
        assert_eq!(node_problem(NodeStatus::Ok("v20.1.0".into())), None);
        assert!(node_problem(NodeStatus::TooOld("v16.0.0".into()))
            .unwrap()
            .contains("v16.0.0"));
        assert!(node_problem(NodeStatus::Missing)
            .unwrap()
            .contains("nodejs.org"));
    }

    #[test]
    fn inside_means_below_not_beside() {
        let base = std::env::temp_dir();
        assert!(inside(&base.join("copies").join("a"), &base.join("copies")));
        assert!(!inside(
            &base.join("copies-old").join("a"),
            &base.join("copies")
        ));
        assert!(!inside(&base.join("copies"), &base.join("copies")));
    }
}
