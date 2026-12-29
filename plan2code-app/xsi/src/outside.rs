//! What happens outside XSI's copy during a run. Before a run XSI notes the
//! person's own folder (its branch, `HEAD`, the status of its files with their
//! times and sizes, and every branch and tag but XSI's own); after each step
//! it compares. Changes are listed on the run with the question whether that
//! was the person, and never changed back (NFR-6).
//!
//! `something_got_out` asks the project's servers, with no sign-in prompt,
//! whether any branch or tag holds a commit of the run or carries XSI's name.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::git::{self, Options};
use crate::project_check::BRANCH;
use crate::settings::ProjectSettings;

/// Asked under the list of changes on the run.
pub const QUESTION: &str =
    "These changed in your own project folder during this run. Was that you?";
/// What the person is told first when something got out.
pub const GOT_OUT_FIRST: &str =
    "XSI stopped this run at once: something from it is already on a server.";

/// One file's place in `git status`, with its size and time on disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileMark {
    pub status: String,
    pub size: Option<u64>,
    pub modified: Option<u128>,
}

/// The person's folder at one moment.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    /// The branch `HEAD` names, or `None` when detached.
    pub branch: Option<String>,
    pub head: Option<String>,
    pub files: BTreeMap<String, FileMark>,
    /// Every branch and tag but XSI's own, by full name, with its commit.
    pub refs: BTreeMap<String, String>,
}

/// Note the person's folder. Nothing in it is written, its index included.
pub fn note(folder: &Path) -> Result<Snapshot, String> {
    let quiet = Options::default().with_env("GIT_OPTIONAL_LOCKS", "0");
    let branch = git::text_with(folder, &["symbolic-ref", "-q", "--short", "HEAD"], &quiet).ok();
    let head = git::text_with(folder, &["rev-parse", "--verify", "-q", "HEAD"], &quiet).ok();
    let status = git::git_with(
        folder,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
        ],
        &quiet,
    )
    .map_err(|e| e.to_string())?;
    let mut files = BTreeMap::new();
    let parts = git::split_z(&status.stdout);
    let mut i = 0;
    while i < parts.len() {
        let entry = &parts[i];
        i += 1;
        if entry.len() < 4 {
            continue;
        }
        let (code, path) = (entry[..2].to_string(), entry[3..].to_string());
        if code.starts_with('R') || code.starts_with('C') {
            // The old name follows.
            i += 1;
        }
        let meta = std::fs::symlink_metadata(folder.join(&path)).ok();
        files.insert(
            path,
            FileMark {
                status: code,
                size: meta.as_ref().map(|m| m.len()),
                modified: meta
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos()),
            },
        );
    }
    let listed = git::text_with(
        folder,
        &[
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/heads",
            "refs/tags",
        ],
        &quiet,
    )
    .map_err(|e| e.to_string())?;
    let own = format!("refs/heads/{BRANCH}");
    let refs = listed
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter(|(_, name)| *name != own)
        .map(|(id, name)| (name.to_string(), id.to_string()))
        .collect();
    Ok(Snapshot {
        branch,
        head,
        files,
        refs,
    })
}

/// One change in the person's folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OutsideChange {
    Branch {
        from: Option<String>,
        to: Option<String>,
    },
    Head {
        branch: Option<String>,
    },
    FileChanged(String),
    FileSettled(String),
    RefAdded(String),
    RefRemoved(String),
    RefMoved(String),
}

fn ref_words(name: &str) -> String {
    if let Some(branch) = name.strip_prefix("refs/heads/") {
        format!("the branch {branch}")
    } else if let Some(tag) = name.strip_prefix("refs/tags/") {
        format!("the tag {tag}")
    } else {
        name.to_string()
    }
}

impl OutsideChange {
    /// One plain sentence.
    pub fn words(&self) -> String {
        let on = |b: &Option<String>| b.clone().unwrap_or_else(|| "no branch".into());
        match self {
            OutsideChange::Branch { from, to } => {
                format!("Your folder is now on {} (it was on {}).", on(to), on(from))
            }
            OutsideChange::Head { branch } => format!("{} moved to another commit.", on(branch)),
            OutsideChange::FileChanged(path) => format!("{path} changed."),
            OutsideChange::FileSettled(path) => {
                format!("{path} is no longer changed: it was committed, put back or removed.")
            }
            OutsideChange::RefAdded(name) => format!("{} was made.", ref_words(name)),
            OutsideChange::RefRemoved(name) => format!("{} was deleted.", ref_words(name)),
            OutsideChange::RefMoved(name) => {
                format!("{} moved to another commit.", ref_words(name))
            }
        }
    }
}

/// What changed between two notes of the person's folder.
pub fn compare(before: &Snapshot, after: &Snapshot) -> Vec<OutsideChange> {
    let mut changes = Vec::new();
    if before.branch != after.branch {
        changes.push(OutsideChange::Branch {
            from: before.branch.clone(),
            to: after.branch.clone(),
        });
    } else if before.head != after.head {
        changes.push(OutsideChange::Head {
            branch: after.branch.clone(),
        });
    }
    let paths: BTreeSet<&String> = before.files.keys().chain(after.files.keys()).collect();
    for path in paths {
        match (before.files.get(path), after.files.get(path)) {
            (Some(_), None) => changes.push(OutsideChange::FileSettled(path.clone())),
            (None, Some(_)) => changes.push(OutsideChange::FileChanged(path.clone())),
            (Some(a), Some(b)) if a != b => changes.push(OutsideChange::FileChanged(path.clone())),
            _ => {}
        }
    }
    let names: BTreeSet<&String> = before.refs.keys().chain(after.refs.keys()).collect();
    for name in names {
        match (before.refs.get(name), after.refs.get(name)) {
            (None, Some(_)) => changes.push(OutsideChange::RefAdded(name.clone())),
            (Some(_), None) => changes.push(OutsideChange::RefRemoved(name.clone())),
            (Some(a), Some(b)) if a != b => changes.push(OutsideChange::RefMoved(name.clone())),
            _ => {}
        }
    }
    changes
}

/// What the servers said.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GotOut {
    /// Every server answered and none holds anything of the run.
    Nothing,
    /// Not every server could be asked: not known, and not a broken rule.
    Unknown(Vec<String>),
    /// Something of the run is on a server: each line says what and where.
    Out(Vec<String>),
}

/// Whether a ref name is one of XSI's: the `XSI` branch in any case, a branch
/// under `xsi/`, a tag named so, or anything under `refs/xsi/`.
fn xsi_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    lower == "refs/heads/xsi"
        || lower.starts_with("refs/heads/xsi/")
        || lower == "refs/tags/xsi"
        || lower.starts_with("refs/tags/xsi/")
        || lower.starts_with("refs/xsi/")
}

/// Ask each of the project's servers, with no sign-in prompt, for branches and
/// tags that hold a commit of `run_commits` or carry XSI's names.
pub fn something_got_out(project: &ProjectSettings, run_commits: &[String]) -> GotOut {
    let folder = &project.folder;
    // A push goes to a remote's push addresses when it has them, and to every
    // one of its addresses: each is asked.
    let mut addresses: Vec<(String, String)> = Vec::new();
    let mut unknown = Vec::new();
    // No remotes listed because git failed is not the same as none.
    if let Err(error) = git::git(folder, &["remote"]) {
        unknown.push(format!(
            "The project's servers could not be listed ({error}), so XSI cannot tell whether anything got out."
        ));
    }
    for remote in crate::safe_env::remotes(folder) {
        for url in remote.urls.iter().chain(remote.push_urls.iter()) {
            if !addresses.iter().any(|(_, known)| known == url) {
                addresses.push((remote.name.clone(), url.clone()));
            }
        }
    }
    let ours: BTreeSet<&str> = run_commits.iter().map(String::as_str).collect();
    let mut out = Vec::new();
    for (name, url) in addresses {
        let remote = format!("{name} ({url})");
        let listed = match git::git_with(
            folder,
            &["ls-remote", "--", url.as_str()],
            &Options::limit(git::NETWORK_LIMIT),
        ) {
            Ok(listed) => listed,
            Err(error) => {
                unknown.push(format!(
                    "{remote} could not be reached ({error}), so XSI cannot tell whether anything got out there."
                ));
                continue;
            }
        };
        let text = String::from_utf8_lossy(&listed.stdout);
        let mut tips: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for line in text.lines() {
            let Some((id, name)) = line.split_once('\t') else {
                continue;
            };
            let name = name.trim_end_matches("^{}");
            if name == "HEAD" {
                continue;
            }
            if xsi_name(name) {
                out.push(format!("{remote} has {name}, under XSI's name."));
            } else if ours.contains(id) {
                out.push(format!("{name} on {remote} is a commit of this run."));
            } else {
                // Several refs can share a commit: each is named.
                tips.entry(id.to_string())
                    .or_default()
                    .push(name.to_string());
            }
        }
        // The other tips this computer knows: does any hold a commit of the run?
        if !ours.is_empty() && !tips.is_empty() {
            match holding(folder, &project.main_branch, &tips, &ours) {
                Ok(names) => {
                    for name in names {
                        out.push(format!("{name} on {remote} holds a commit of this run."));
                    }
                }
                Err(error) => unknown.push(format!(
                    "{remote} could not be compared with this run ({error}), so XSI cannot tell whether anything got out there."
                )),
            }
        }
    }
    if !out.is_empty() {
        GotOut::Out(out)
    } else if !unknown.is_empty() {
        GotOut::Unknown(unknown)
    } else {
        GotOut::Nothing
    }
}

/// Of `tips` (commit to ref names), the names of those that hold one of `ours`.
/// Two calls find whether any does, whatever the number of tips; only then is
/// each tip asked on its own, to name it. A git failure is an error, never
/// "none of them".
fn holding(
    folder: &Path,
    main_branch: &str,
    tips: &BTreeMap<String, Vec<String>>,
    ours: &BTreeSet<&str>,
) -> Result<Vec<String>, String> {
    let mut ask = Vec::new();
    for id in tips.keys() {
        ask.extend_from_slice(id.as_bytes());
        ask.push(b'\n');
    }
    // Which of the tips this computer has: unknown ones print "missing".
    let known: Vec<String> = git::git_with(
        folder,
        &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        &Options::default().with_stdin(ask),
    )
    .map(|out| {
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| line.strip_suffix(" commit"))
            .map(str::to_string)
            .collect()
    })
    .map_err(|e| e.to_string())?;
    if known.is_empty() {
        return Ok(Vec::new());
    }
    let mut revs = known.join("\n");
    // `^ref`, not `--not`: `rev-list --stdin` reads `--not` only from git 2.42.
    // A main branch this computer does not have leaves nothing out.
    let main = format!("refs/heads/{main_branch}");
    if git::yes(folder, &["rev-parse", "--verify", "-q", &main]).map_err(|e| e.to_string())? {
        revs.push_str(&format!("\n^{main}"));
    }
    revs.push('\n');
    let reachable = git::git_with(
        folder,
        &["rev-list", "--stdin"],
        &Options::default().with_stdin(revs.into_bytes()),
    )
    .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
    .map_err(|e| e.to_string())?;
    if !reachable.lines().any(|id| ours.contains(id.trim())) {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    for id in &known {
        let mut holds = false;
        for commit in ours {
            if git::yes(
                folder,
                &["merge-base", "--is-ancestor", commit, id.as_str()],
            )
            .map_err(|e| e.to_string())?
            {
                holds = true;
                break;
            }
        }
        if holds {
            names.extend(tips.get(id).into_iter().flatten().cloned());
        }
    }
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(status: &str, size: u64) -> FileMark {
        FileMark {
            status: status.into(),
            size: Some(size),
            modified: Some(1),
        }
    }

    #[test]
    fn changes_are_named_one_by_one() {
        let mut before = Snapshot {
            branch: Some("main".into()),
            head: Some("a".into()),
            ..Snapshot::default()
        };
        before.files.insert("notes.md".into(), mark(" M", 3));
        before.files.insert("done.md".into(), mark("??", 1));
        before.refs.insert("refs/heads/main".into(), "a".into());
        before.refs.insert("refs/tags/v1".into(), "a".into());
        let mut after = before.clone();
        assert!(compare(&before, &after).is_empty());
        after.head = Some("b".into());
        after.files.insert("notes.md".into(), mark(" M", 4));
        after.files.remove("done.md");
        after.files.insert("new.md".into(), mark("??", 1));
        after.refs.insert("refs/heads/main".into(), "b".into());
        after.refs.remove("refs/tags/v1");
        after.refs.insert("refs/heads/try".into(), "b".into());
        let words: Vec<String> = compare(&before, &after)
            .iter()
            .map(OutsideChange::words)
            .collect();
        assert_eq!(
            words,
            vec![
                "main moved to another commit.",
                "done.md is no longer changed: it was committed, put back or removed.",
                "new.md changed.",
                "notes.md changed.",
                "the branch main moved to another commit.",
                "the branch try was made.",
                "the tag v1 was deleted.",
            ]
        );
        after.branch = Some("try".into());
        assert_eq!(
            compare(&before, &after)[0].words(),
            "Your folder is now on try (it was on main)."
        );
    }

    #[test]
    fn xsi_names_in_any_case() {
        for yes in [
            "refs/heads/XSI",
            "refs/heads/xsi",
            "refs/heads/xsi/run-1",
            "refs/xsi/p/unfinished/1",
            "refs/tags/XSI",
        ] {
            assert!(xsi_name(yes), "{yes}");
        }
        for no in ["refs/heads/main", "refs/heads/xsi-notes", "refs/tags/v1"] {
            assert!(!xsi_name(no), "{no}");
        }
    }
}
