//! The guard: before each commit, the loop's included, the changed files in a
//! copy are checked against the project's off-limits files and folders, its
//! picked private files, secrets (by name and by content), files over 5 MB
//! and links that leave the copy. First, the changelog and the version lines
//! a run changed are put back; that is not a broken rule (FR-36).
//!
//! The loop reaches it through its quick check, `xsi.mjs check <file>`, which
//! posts to the door's `check` call with a key read from a file in XSI's own
//! folder, never from the agent's environment.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use plan2code_app_lib::board_files::is_board_path;
use plan2code_app_lib::loop_commit::{denied, too_big, StagedFile, MAX_STAGED_BYTES};
use serde_json::{json, Value};

use crate::door::Door;
use crate::git::{self, Options};
use crate::project_check::{inside, same_folder};
use crate::project_copy::{add_all_but, back_on_branch, link_out, nested_repos, safe_relative};
use crate::settings::ProjectSettings;

/// Bytes read from the start of a file to tell text from binary.
const SNIFF: usize = 8000;

/// One changed file in the copy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Changed {
    pub path: String,
    /// The name it had before, for a rename.
    pub old_path: Option<String>,
    pub deleted: bool,
}

impl Changed {
    pub fn file(path: &str) -> Changed {
        Changed {
            path: path.to_string(),
            old_path: None,
            deleted: false,
        }
    }
}

/// Which rule a file broke.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Rule {
    OffLimits,
    PrivateFile,
    /// A secret by its name: what `loop_commit::denied` called it.
    SecretName(&'static str),
    /// A secret inside the file: what it looks like.
    SecretContent(&'static str),
    TooBig,
    LinkOutside,
    /// A folder that is a git repository of its own: a commit would hold only
    /// its commit's id, never its files.
    NestedRepo,
}

/// A broken rule and the file that broke it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Broken {
    pub file: String,
    pub rule: Rule,
}

impl Broken {
    /// One plain sentence.
    pub fn words(&self) -> String {
        let file = &self.file;
        match &self.rule {
            Rule::OffLimits => format!("{file} is off-limits for this project."),
            Rule::PrivateFile => format!("{file} is one of the picked private files."),
            Rule::SecretName(what) => format!("{file} looks like {what} by its name."),
            Rule::SecretContent(what) => format!("{file} holds what looks like {what}."),
            Rule::TooBig => format!("{file} is over 5 MB."),
            Rule::LinkOutside => format!("{file} is a link that points outside the copy."),
            Rule::NestedRepo => format!(
                "{file} is a git repository of its own, so its files would not be committed. Delete {file}/.git (only that one, never the .git at the top of the copy), then run `git rm -r -f -q --cached --ignore-unmatch -- \":(literal){file}\"`."
            ),
        }
    }

    fn rule_name(&self) -> &'static str {
        match self.rule {
            Rule::OffLimits => "off-limits",
            Rule::PrivateFile => "private-file",
            Rule::SecretName(_) => "secret-name",
            Rule::SecretContent(_) => "secret-content",
            Rule::TooBig => "too-big",
            Rule::LinkOutside => "link-outside",
            Rule::NestedRepo => "nested-repo",
        }
    }
}

/// A file whose changelog or version lines were put back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PutBack {
    pub file: String,
    /// Lines put back; 0 when the whole file was.
    pub lines: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GuardResult {
    pub broken: Vec<Broken>,
    pub put_back: Vec<PutBack>,
}

impl GuardResult {
    pub fn passed(&self) -> bool {
        self.broken.is_empty()
    }

    /// The one line the check prints.
    pub fn line(&self) -> String {
        let put_back = if self.put_back.is_empty() {
            String::new()
        } else {
            let files: Vec<&str> = self.put_back.iter().map(|p| p.file.as_str()).collect();
            format!(" Put back the version lines in {}.", files.join(", "))
        };
        match self.broken.as_slice() {
            [] => format!("XSI check passed.{put_back}"),
            [one] => format!(
                "XSI check: {} Nothing may be committed.{put_back}",
                one.words()
            ),
            [first, rest @ ..] => format!(
                "XSI check: {} ({} more broken.) Nothing may be committed.{put_back}",
                first.words(),
                rest.len()
            ),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "ok": true,
            "passed": self.passed(),
            "line": self.line(),
            "broken": self.broken.iter().map(|b| json!({
                "file": b.file, "rule": b.rule_name(), "words": b.words(),
            })).collect::<Vec<_>>(),
            "putBack": self.put_back.iter().map(|p| json!({ "file": p.file, "lines": p.lines })).collect::<Vec<_>>(),
        })
    }
}

/* ------------------------------------------------------------ the changes */

/// Everything that differs from the copy's HEAD and could be committed: the
/// files in its index and the tracked and untracked files on disk (ignored
/// ones only when already in the index). The copy's own index is left alone.
pub fn changed_files(copy: &Path) -> Result<Vec<Changed>, String> {
    let index = std::env::temp_dir().join(format!(
        "xsi-guard-{}-{}.index",
        std::process::id(),
        crate::door::random_key()
    ));
    let result = (|| {
        let own =
            git::text(copy, &["rev-parse", "--git-path", "index"]).map_err(|e| e.to_string())?;
        let own = copy.join(own);
        if own.is_file() {
            std::fs::copy(&own, &index).map_err(|e| format!("the index could not be read: {e}"))?;
        } else {
            git::git_with(
                copy,
                &["read-tree", "HEAD"],
                &Options::default().with_index(&index),
            )
            .map_err(|e| e.to_string())?;
        }
        let options = Options::default().with_index(&index);
        // A repository inside the copy is named by itself: git adds only its
        // commit's id, and refuses the whole add when it has no commit yet.
        let nested = nested_repos(copy, &options)?;
        git::git_with(copy, &add_all_but(&nested), &options).map_err(|e| e.to_string())?;
        let out = git::git_with(
            copy,
            &[
                "diff",
                "--cached",
                "--name-status",
                "-z",
                "-M",
                "--no-ext-diff",
                "HEAD",
            ],
            &options,
        )
        .map_err(|e| e.to_string())?;
        let mut changed = parse_name_status(&out.stdout);
        changed.extend(nested.iter().map(|name| Changed::file(name)));
        Ok(changed)
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// `--name-status -z` output: `M\0path\0`, `R100\0old\0new\0`.
pub fn parse_name_status(bytes: &[u8]) -> Vec<Changed> {
    let parts = git::split_z(bytes);
    let mut out = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        let status = parts[i].as_str();
        if status.starts_with('R') || status.starts_with('C') {
            if let (Some(old), Some(new)) = (parts.get(i + 1), parts.get(i + 2)) {
                out.push(Changed {
                    path: new.clone(),
                    // A copy keeps its source: only a rename has an old name.
                    old_path: status.starts_with('R').then(|| old.clone()),
                    deleted: false,
                });
            }
            i += 3;
        } else {
            if let Some(path) = parts.get(i + 1) {
                out.push(Changed {
                    path: path.clone(),
                    old_path: None,
                    deleted: status.starts_with('D'),
                });
            }
            i += 2;
        }
    }
    out
}

/* ------------------------------------------------------------- the boards */

/// Put every changed canvas board in the copy back to the copy's HEAD: boards
/// are not changed in a run. A change to an off-limits file is left alone, so
/// the guard reports it. Returns the names put back, sorted. Nothing is ever
/// changed through a link: a link standing where the boards are goes itself.
pub fn put_back_boards(copy: &Path, project: &ProjectSettings) -> Result<Vec<String>, String> {
    let mut put_back = BTreeSet::new();
    for change in changed_files(copy)? {
        let names = [Some(change.path.as_str()), change.old_path.as_deref()];
        let names = || names.into_iter().flatten();
        if !names().any(|name| is_board_path(name) || is_boards_link(copy, name))
            || names().any(|name| is_off_limits(project, name))
        {
            continue;
        }
        // Both names of a rename.
        for name in names() {
            if put_back_board(copy, project, name)
                .map_err(|why| format!("{name} could not be put back: {why}"))?
            {
                put_back.insert(name.to_string());
            }
        }
    }
    Ok(put_back.into_iter().collect())
}

/// The one line a run notes for the boards `put_back_boards` named. A board's
/// pictures count with it and are not named.
pub fn boards_note(names: &[String]) -> Option<String> {
    if names.is_empty() {
        return None;
    }
    let boards: BTreeSet<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|name| is_board_path(name) && name.ends_with(".canvas"))
        .collect();
    let what = if boards.is_empty() {
        "canvas board files".to_string()
    } else {
        let short: Vec<&str> = boards
            .iter()
            .map(|name| name.rsplit('/').next().unwrap_or(name))
            .collect();
        format!(
            "{} canvas board{} ({})",
            boards.len(),
            if boards.len() == 1 { "" } else { "s" },
            short.join(", ")
        )
    };
    Some(format!(
        "XSI left out changes to {what}: boards are not changed in a run."
    ))
}

/// Whether `name` is a project's `.plan2code` or `.plan2code/boards` itself.
fn holds_boards(name: &str) -> bool {
    let mut parts = name.rsplit('/');
    match parts.next() {
        Some(".plan2code") => true,
        Some("boards") => parts.next() == Some(".plan2code"),
        _ => false,
    }
}

fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// Whether `name` is where boards live and is a link now, which git on unix
/// lists as one new file of that name.
fn is_boards_link(copy: &Path, name: &str) -> bool {
    holds_boards(name) && is_link(&copy.join(name))
}

/// The first link (a junction included) on the way to `name`, or at it.
fn link_on_way(copy: &Path, name: &str) -> Option<String> {
    let mut so_far = String::new();
    for part in name.split('/') {
        if !so_far.is_empty() {
            so_far.push('/');
        }
        so_far.push_str(part);
        if is_link(&copy.join(&so_far)) {
            return Some(so_far);
        }
    }
    None
}

/// Put one changed path back to HEAD; false when it was left as it is.
fn put_back_board(copy: &Path, project: &ProjectSettings, name: &str) -> Result<bool, String> {
    let said = |e: git::GitError| e.to_string();
    let mut name = name.to_string();
    if let Some(link) = link_on_way(copy, &name) {
        // A link above the project's `.plan2code`, one the last commit holds,
        // or one with something off-limits behind it: not XSI's to remove.
        if !(holds_boards(&link) || is_board_path(&link))
            || touches_off_limits(project, &link)
            || is_link_at(copy, "HEAD", &link)
        {
            return Ok(false);
        }
        // The link itself, never what it points to. On Windows a link to a
        // folder goes with remove_dir.
        let at = copy.join(&link);
        std::fs::remove_file(&at)
            .or_else(|_| std::fs::remove_dir(&at))
            .map_err(|e| e.to_string())?;
        // Everything the last commit holds behind it comes back.
        name = link;
    }
    let at = copy.join(&name);
    let folder = std::fs::symlink_metadata(&at).is_ok_and(|meta| meta.is_dir());
    let in_head = is_at(copy, "HEAD", &name).map_err(said)?;
    if in_head {
        // A folder standing where HEAD has a file or a link goes first, by XSI:
        // git on Windows deletes through a junction in it, and this removes
        // the junction alone.
        if folder && is_blob_at(copy, "HEAD", &name).map_err(said)? {
            if touches_off_limits(project, &name) {
                return Ok(false);
            }
            std::fs::remove_dir_all(&at).map_err(|e| e.to_string())?;
        }
        git::git(
            copy,
            &[
                "--literal-pathspecs",
                "restore",
                "--source=HEAD",
                "--staged",
                "--worktree",
                "--",
                &name,
            ],
        )
        .map_err(said)?;
        return Ok(true);
    }
    // A folder HEAD does not hold, with something off-limits in it, stays.
    if folder && touches_off_limits(project, &name) {
        return Ok(false);
    }
    git::git(
        copy,
        &[
            "--literal-pathspecs",
            "rm",
            "-r",
            "-f",
            "-q",
            "--cached",
            "--ignore-unmatch",
            "--",
            &name,
        ],
    )
    .map_err(said)?;
    let removed = if folder {
        std::fs::remove_dir_all(&at)
    } else {
        std::fs::remove_file(&at)
    };
    // Gone already, or a file stands where its folder was (a file that was
    // inside a folder just removed).
    use std::io::ErrorKind::{NotADirectory, NotFound};
    match removed {
        Err(e) if !matches!(e.kind(), NotFound | NotADirectory) => Err(e.to_string()),
        _ => Ok(true),
    }
}

/* -------------------------------------------------------------- the rules */

/// A path in one spelling for comparing: `/` between parts, no `./`, no
/// trailing `/`, lower case (so `Secrets/` and `secrets/` are one folder on
/// every system).
fn spelled(path: &str) -> String {
    let path = path.trim().replace('\\', "/");
    path.trim_start_matches("./")
        .trim_end_matches('/')
        .to_lowercase()
}

fn under(path: &str, entry: &str) -> bool {
    let (path, entry) = (spelled(path), spelled(entry));
    !entry.is_empty()
        && (path == entry
            || (path.len() > entry.len()
                && path.starts_with(&entry)
                && path.as_bytes()[entry.len()] == b'/'))
}

/// Whether `path` is one of the project's off-limits files or inside one of
/// its off-limits folders.
pub fn is_off_limits(project: &ProjectSettings, path: &str) -> bool {
    project
        .off_limits_files
        .iter()
        .any(|entry| under(path, entry))
}

/// Whether `path` is off-limits or is a folder that holds something that is:
/// for an idea's list of what it would touch, where `src/` touches
/// `src/secret.rs`.
pub fn touches_off_limits(project: &ProjectSettings, path: &str) -> bool {
    project
        .off_limits_files
        .iter()
        .any(|entry| under(path, entry) || under(entry, path.trim_end_matches('/')))
}

/// Put back the changelog and version lines, then check every changed file.
/// Lines that could not be put back are an error, never a pass.
pub fn check(
    copy: &Path,
    project: &ProjectSettings,
    base: &str,
    changed_files: &[Changed],
) -> Result<GuardResult, String> {
    let put_back = put_back_version_lines(copy, project, base)?;
    Ok(GuardResult {
        broken: rules(copy, project, changed_files),
        put_back,
    })
}

/// `check` over everything that changed in the copy, listed after the lines
/// are put back.
pub fn check_copy(
    copy: &Path,
    project: &ProjectSettings,
    base: &str,
) -> Result<GuardResult, String> {
    let put_back = put_back_version_lines(copy, project, base)?;
    let mut broken = rules(copy, project, &changed_files(copy)?);
    // An agent told never to commit may still have: its commits count too.
    for one in rules_in_commits(copy, project, base)? {
        if !broken.contains(&one) {
            broken.push(one);
        }
    }
    Ok(GuardResult { broken, put_back })
}

/// The rule a file breaks by its names alone.
fn broken_by_name(project: &ProjectSettings, change: &Changed) -> Option<Broken> {
    let names = || std::iter::once(change.path.as_str()).chain(change.old_path.as_deref());
    let broken = |file: &str, rule: Rule| {
        Some(Broken {
            file: file.to_string(),
            rule,
        })
    };
    if let Some(name) = names().find(|name| is_off_limits(project, name)) {
        return broken(name, Rule::OffLimits);
    }
    if let Some(name) = names().find(|name| {
        project
            .private_files
            .iter()
            .any(|file| spelled(file) == spelled(name))
    }) {
        return broken(name, Rule::PrivateFile);
    }
    if change.deleted {
        return None;
    }
    denied(&change.path).and_then(|what| broken(&change.path, Rule::SecretName(what)))
}

/// Every rule the commits after `base` break, each commit looked at by itself:
/// a secret added in one and taken out in the next is still in the history.
pub fn rules_in_commits(
    copy: &Path,
    project: &ProjectSettings,
    base: &str,
) -> Result<Vec<Broken>, String> {
    let commits = git::text(copy, &["rev-list", "--reverse", &format!("{base}..HEAD")])
        .map_err(|e| e.to_string())?;
    let mut found: Vec<Broken> = Vec::new();
    for commit in commits.lines() {
        let out = git::git(
            copy,
            &[
                "diff",
                "--raw",
                "--no-abbrev",
                "-z",
                "-M",
                "--no-ext-diff",
                &format!("{commit}^"),
                commit,
            ],
        )
        .map_err(|e| e.to_string())?;
        for (change, mode, blob) in parse_raw(&out.stdout) {
            let broken = match broken_by_name(project, &change) {
                Some(broken) => Some(broken),
                None if change.deleted => None,
                None => broken_in_blob(copy, &change.path, &mode, &blob)?,
            };
            if let Some(broken) = broken.filter(|b| !found.contains(b)) {
                found.push(broken);
            }
        }
    }
    Ok(found)
}

/// `--raw -z` output, `:<modes> <blobs> <status>\0path\0[new\0]`: each change
/// with its new mode and blob.
fn parse_raw(bytes: &[u8]) -> Vec<(Changed, String, String)> {
    let mut parts = git::split_z(bytes).into_iter();
    let mut out = Vec::new();
    while let Some(head) = parts.next() {
        let fields: Vec<&str> = head.split(' ').collect();
        let (Some(mode), Some(blob), Some(status), Some(first)) =
            (fields.get(1), fields.get(3), fields.get(4), parts.next())
        else {
            break;
        };
        let two = status.starts_with(['R', 'C']);
        let Some(path) = (if two {
            parts.next()
        } else {
            Some(first.clone())
        }) else {
            break;
        };
        out.push((
            Changed {
                path,
                old_path: status.starts_with('R').then_some(first),
                deleted: status.starts_with('D'),
            },
            mode.to_string(),
            blob.to_string(),
        ));
    }
    out
}

/// The rule a committed file breaks by what it holds.
fn broken_in_blob(
    copy: &Path,
    file: &str,
    mode: &str,
    blob: &str,
) -> Result<Option<Broken>, String> {
    // The same commits are checked again after every phase: a blob that held
    // nothing wrong once holds nothing wrong for good.
    static CLEAN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let clean = CLEAN.get_or_init(|| Mutex::new(HashSet::new()));
    let broken = |rule: Rule| {
        Ok(Some(Broken {
            file: file.to_string(),
            rule,
        }))
    };
    let read = || {
        git::git(copy, &["cat-file", "blob", blob])
            .map(|out| out.stdout)
            .map_err(|e| e.to_string())
    };
    match mode {
        // A repository inside the copy: a commit's id, none of its files.
        "160000" => return broken(Rule::NestedRepo),
        "120000" => {
            let target = String::from_utf8_lossy(&read()?).into_owned();
            return if target_leaves(copy, &copy.join(file), Path::new(&target)) {
                broken(Rule::LinkOutside)
            } else {
                Ok(None)
            };
        }
        _ => {}
    }
    if clean
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .contains(blob)
    {
        return Ok(None);
    }
    let bytes = git::text(copy, &["cat-file", "-s", blob])
        .map_err(|e| e.to_string())?
        .parse::<u64>()
        .map_err(|e| e.to_string())?;
    if too_big(&StagedFile {
        path: file.to_string(),
        bytes,
    }) {
        return broken(Rule::TooBig);
    }
    if bytes <= MAX_STAGED_BYTES {
        if let Some(what) = secret_in(&read()?) {
            return broken(Rule::SecretContent(what));
        }
    }
    clean
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(blob.to_string());
    Ok(None)
}

/// Every rule `changed` breaks.
pub fn rules(copy: &Path, project: &ProjectSettings, changed: &[Changed]) -> Vec<Broken> {
    let mut broken: Vec<Broken> = Vec::new();
    for change in changed {
        if let Some(one) = broken_by_name(project, change) {
            broken.push(one);
            continue;
        }
        if change.deleted {
            continue;
        }
        let file = change.path.as_str();
        // A file behind a junction looks like any other, so the way to it is
        // looked at too. Named once, however many files are behind it.
        if let Some(link) = link_out(copy, file) {
            let one = Broken {
                file: link,
                rule: Rule::LinkOutside,
            };
            if !broken.contains(&one) {
                broken.push(one);
            }
            continue;
        }
        let full = copy.join(file);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        let mut push = |file: &str, rule: Rule| {
            broken.push(Broken {
                file: file.to_string(),
                rule,
            })
        };
        if meta.file_type().is_symlink() {
            if link_leaves(copy, &full) {
                push(file, Rule::LinkOutside);
            }
            continue;
        }
        if meta.is_dir() {
            if is_nested_repo(copy, file) {
                push(file, Rule::NestedRepo);
            }
            continue;
        }
        if too_big(&StagedFile {
            path: file.to_string(),
            bytes: meta.len(),
        }) {
            push(file, Rule::TooBig);
            continue;
        }
        if meta.is_file() && meta.len() <= MAX_STAGED_BYTES {
            if let Ok(bytes) = std::fs::read(&full) {
                if let Some(what) = secret_in(&bytes) {
                    push(file, Rule::SecretContent(what));
                }
            }
        }
    }
    broken
}

/// Whether the folder `name` is a repository of its own: it holds a `.git`, or
/// git's index has it as one.
fn is_nested_repo(copy: &Path, name: &str) -> bool {
    std::fs::symlink_metadata(copy.join(name).join(".git")).is_ok()
        || git::text(
            copy,
            &["ls-files", "-s", "--", &format!(":(literal){name}")],
        )
        .is_ok_and(|said| said.lines().any(|line| line.starts_with("160000 ")))
}

/// Whether a folder on the way to `name` in `copy` is a link (of any kind) out
/// of the copy.
fn behind_link_out(copy: &Path, name: &str) -> bool {
    let mut at = copy.to_path_buf();
    name.split('/').any(|part| {
        at.push(part);
        std::fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink())
            && link_leaves(copy, &at)
    })
}

/// Whether the link at `link` points to a place outside `copy`.
pub(crate) fn link_leaves(copy: &Path, link: &Path) -> bool {
    match std::fs::read_link(link) {
        Ok(target) => target_leaves(copy, link, &target),
        Err(_) => true,
    }
}

/// Whether a link at `link` to `target` points to a place outside `copy`.
fn target_leaves(copy: &Path, link: &Path, target: &Path) -> bool {
    let joined = if target.is_absolute() {
        target.to_path_buf()
    } else {
        link.parent().unwrap_or(copy).join(target)
    };
    let mut plain = PathBuf::new();
    for part in joined.components() {
        match part {
            Component::ParentDir => {
                plain.pop();
            }
            Component::CurDir => {}
            other => plain.push(other),
        }
    }
    let resolved = std::fs::canonicalize(&plain).unwrap_or(plain);
    !(inside(&resolved, copy) || same_folder(&resolved, copy))
}

/// What a file's bytes look like they hold, if a known kind of secret.
pub fn secret_in(bytes: &[u8]) -> Option<&'static str> {
    if bytes[..bytes.len().min(SNIFF)].contains(&0) {
        return None;
    }
    if private_key_block(bytes) {
        return Some("a private key");
    }
    type Class = fn(u8) -> bool;
    let alnum: Class = |b| b.is_ascii_alphanumeric();
    let word: Class = |b| b.is_ascii_alphanumeric() || b == b'_';
    let upper: Class = |b| b.is_ascii_uppercase() || b.is_ascii_digit();
    let google: Class = |b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    let slack: Class = |b| b.is_ascii_alphanumeric() || b == b'-';
    let hook: Class = |b| b.is_ascii_alphanumeric() || b == b'/' || b == b'_';
    let patterns: [(&str, Class, usize, &'static str); 18] = [
        ("ghp_", alnum, 36, "a GitHub token"),
        ("gho_", alnum, 36, "a GitHub token"),
        ("ghu_", alnum, 36, "a GitHub token"),
        ("ghs_", alnum, 36, "a GitHub token"),
        ("ghr_", alnum, 36, "a GitHub token"),
        ("github_pat_", word, 22, "a GitHub token"),
        ("npm_", alnum, 36, "an npm token"),
        ("AKIA", upper, 16, "an AWS key"),
        ("ASIA", upper, 16, "an AWS key"),
        ("AIza", google, 35, "a Google API key"),
        ("xoxb-", slack, 10, "a Slack token"),
        ("xoxp-", slack, 10, "a Slack token"),
        ("xoxa-", slack, 10, "a Slack token"),
        ("xoxr-", slack, 10, "a Slack token"),
        ("xoxs-", slack, 10, "a Slack token"),
        ("hooks.slack.com/services/T", hook, 20, "a Slack webhook"),
        ("sk_live_", alnum, 16, "a Stripe live key"),
        ("rk_live_", alnum, 16, "a Stripe live key"),
    ];
    for (prefix, class, least, what) in patterns {
        let prefix = prefix.as_bytes();
        let mut from = 0;
        while let Some(at) = find(&bytes[from..], prefix).map(|i| i + from) {
            from = at + 1;
            if at > 0 && bytes[at - 1].is_ascii_alphanumeric() {
                continue;
            }
            let body = bytes[at + prefix.len()..]
                .iter()
                .take_while(|b| class(**b))
                .count();
            if body >= least {
                return Some(what);
            }
        }
    }
    None
}

fn private_key_block(bytes: &[u8]) -> bool {
    let mut from = 0;
    while let Some(at) = find(&bytes[from..], b"-----BEGIN ").map(|i| i + from) {
        from = at + 1;
        let line_end = bytes[at..]
            .iter()
            .position(|b| *b == b'\n')
            .map_or(bytes.len(), |i| at + i);
        let line = String::from_utf8_lossy(&bytes[at..line_end]);
        let line = line.trim_end();
        if line.contains("PRIVATE KEY") && line.ends_with("-----") {
            return true;
        }
    }
    false
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/* ---------------------------------------------- changelog and version lines */

/// Whether a file at the top of the project is its changelog.
fn is_changelog(name: &str) -> bool {
    let lower = name.to_lowercase();
    !lower.contains('/') && (lower == "changelog.md" || lower == "changelog")
}

/// A line XSI knows as a version line: `"version": "1.2.3"` (JSON),
/// `version = "1.2.3"` (TOML) or `__version__ = "1.2.3"` (Python).
pub fn is_version_line(line: &str) -> bool {
    let line = line.trim().trim_end_matches(',');
    let rest = if let Some(rest) = line.strip_prefix("\"version\"") {
        rest.trim_start().strip_prefix(':')
    } else if let Some(rest) = line.strip_prefix("__version__") {
        rest.trim_start().strip_prefix('=')
    } else if let Some(rest) = line.strip_prefix("version") {
        rest.trim_start().strip_prefix('=')
    } else {
        None
    };
    let Some(value) = rest.map(str::trim) else {
        return false;
    };
    let quoted = |q: char| value.len() >= 2 && value.starts_with(q) && value.ends_with(q);
    quoted('"') || quoted('\'')
}

/// Put the changelog back as it was at `base`, and in each of the project's
/// version files the version lines a run changed, leaving every other edit in
/// those files. The files touched, with how many lines.
pub fn put_back_version_lines(
    copy: &Path,
    project: &ProjectSettings,
    base: &str,
) -> Result<Vec<PutBack>, String> {
    // An unknown base would make the changelog look new, and it would go.
    if !git::yes(
        copy,
        &["rev-parse", "--verify", "-q", &format!("{base}^{{commit}}")],
    )
    .unwrap_or(false)
    {
        return Err(format!("{base} is not a commit in the copy"));
    }
    let mut done = Vec::new();
    for name in changelogs(copy, base) {
        let full = copy.join(&name);
        let linked_now = std::fs::symlink_metadata(&full).is_ok_and(|m| m.file_type().is_symlink());
        let linked_at_base = is_link_at(copy, base, &name);
        if linked_now || linked_at_base {
            // A link is compared and put back as a link: reading or writing
            // through it would reach its target, even one outside the copy.
            if put_back_link(copy, base, &name, linked_now, linked_at_base)? {
                done.push(PutBack {
                    file: name,
                    lines: 0,
                });
            }
            continue;
        }
        // Asked first: a git that fails must not look like no changelog.
        let spot = format!("{base}:{name}");
        let failed = |e: git::GitError| format!("{name} could not be compared with {base}: {e}");
        let at_base = if is_at(copy, base, &name).map_err(failed)? {
            let out = git::git(copy, &["cat-file", "--filters", &spot]).map_err(failed)?;
            Some(out.stdout)
        } else {
            None
        };
        let now = std::fs::read(&full).ok();
        if now == at_base {
            continue;
        }
        match at_base {
            Some(bytes) => std::fs::write(&full, bytes)
                .map_err(|e| format!("{name} could not be put back: {e}"))?,
            None => std::fs::remove_file(&full)
                .map_err(|e| format!("{name} could not be put back: {e}"))?,
        }
        done.push(PutBack {
            file: name,
            lines: 0,
        });
    }
    for file in &project.version_files {
        let Some(name) = safe_relative(file) else {
            continue;
        };
        // A linked version file is skipped, and one behind a link out of the
        // copy: writing it would reach the target.
        if is_changelog(&name)
            || behind_link_out(copy, &name)
            || !std::fs::symlink_metadata(copy.join(&name)).is_ok_and(|m| m.is_file())
        {
            continue;
        }
        let lines = put_back_lines_in(copy, base, &name)?;
        if lines > 0 {
            done.push(PutBack { file: name, lines });
        }
    }
    Ok(done)
}

/// Whether `name` is in `base`. Unlike `cat-file -e`, `ls-tree` fails only when
/// git could not tell.
fn is_at(copy: &Path, base: &str, name: &str) -> Result<bool, git::GitError> {
    git::git(copy, &["ls-tree", "-z", base, "--", name]).map(|out| !out.stdout.is_empty())
}

/// Whether `name` is a blob in `base`: a file or a link, not a folder or a
/// submodule.
fn is_blob_at(copy: &Path, base: &str, name: &str) -> Result<bool, git::GitError> {
    // `<mode> <kind> <id>\t<name>`
    git::git(copy, &["ls-tree", "-z", base, "--", name])
        .map(|out| out.stdout.split(|b| *b == b' ').nth(1) == Some(b"blob".as_slice()))
}

/// Whether `name` is a link (mode 120000) in `base`.
fn is_link_at(copy: &Path, base: &str, name: &str) -> bool {
    git::git(copy, &["ls-tree", "-z", base, "--", name])
        .map(|out| out.stdout.starts_with(b"120000 "))
        .unwrap_or(false)
}

/// Put back a changelog that is a link now or was one at `base`, never
/// through the link: a link compares by where it points, the one in the copy
/// is removed (never its target), and git writes `base`'s entry again. Whether
/// anything changed.
fn put_back_link(
    copy: &Path,
    base: &str,
    name: &str,
    linked_now: bool,
    linked_at_base: bool,
) -> Result<bool, String> {
    let full = copy.join(name);
    if linked_at_base {
        let pointed = git::git(copy, &["cat-file", "blob", &format!("{base}:{name}")])
            .map_err(|e| format!("{name} could not be compared with {base}: {e}"))?
            .stdout;
        let same = if linked_now {
            let points = std::fs::read_link(&full).map_err(|e| format!("{name}: {e}"))?;
            points.to_string_lossy().replace('\\', "/") == String::from_utf8_lossy(&pointed)
        } else {
            // Without core.symlinks (Windows) git writes a link as a plain
            // file holding where it points.
            std::fs::read(&full).is_ok_and(|now| now == pointed)
        };
        if same {
            return Ok(false);
        }
    }
    // Asked before anything is removed, so a git that does not answer leaves
    // the file as it is.
    let at_base = is_at(copy, base, name)
        .map_err(|e| format!("{name} could not be compared with {base}: {e}"))?;
    if std::fs::symlink_metadata(&full).is_ok() {
        // On Windows a link to a folder goes with remove_dir.
        std::fs::remove_file(&full)
            .or_else(|_| std::fs::remove_dir(&full))
            .map_err(|e| format!("{name} could not be put back: {e}"))?;
    }
    if at_base {
        git::git(
            copy,
            &[
                "restore",
                &format!("--source={base}"),
                "--worktree",
                "--",
                name,
            ],
        )
        .map_err(|e| format!("{name} could not be put back: {e}"))?;
    }
    Ok(true)
}

/// The changelog's name in the copy or at `base`.
fn changelogs(copy: &Path, base: &str) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(copy)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| is_changelog(name))
        .collect();
    if let Ok(out) = git::git(copy, &["ls-tree", "-z", "--name-only", base]) {
        for name in git::split_z(&out.stdout) {
            if is_changelog(&name) && !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

/// Put back, in `name`, every changed stretch made only of version lines.
fn put_back_lines_in(copy: &Path, base: &str, name: &str) -> Result<usize, String> {
    let out = match git::git(
        copy,
        &[
            "diff",
            "-U0",
            // The person's diff.interHunkContext would join stretches.
            "--inter-hunk-context=0",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--text",
            "--no-renames",
            base,
            "--",
            name,
        ],
    ) {
        // A file not in `base` still diffs (every line added), so a failure
        // here is real: version lines would get through unseen.
        Ok(out) => out,
        Err(error) => return Err(format!("{name} could not be compared with {base}: {error}")),
    };
    let full = copy.join(name);
    let bytes = std::fs::read(&full).map_err(|e| format!("{name}: {e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    let own = own_version_lines(name, &text);
    // One character per byte, so a file that is not UTF-8 keeps its others.
    let by_byte = |bytes: &[u8]| bytes.iter().map(|&b| char::from(b)).collect::<String>();
    let replacements = version_hunks(&by_byte(&out.stdout), &own);
    if replacements.is_empty() {
        return Ok(0);
    }
    let mut lines: Vec<String> = by_byte(&bytes)
        .split_inclusive('\n')
        .map(str::to_string)
        .collect();
    let mut count = 0;
    for (number, old) in &replacements {
        let Some(line) = lines.get_mut(number - 1) else {
            continue;
        };
        let ending = if line.ends_with("\r\n") {
            "\r\n"
        } else if line.ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let now = line.trim_end_matches(['\r', '\n']);
        *line = format!("{}{ending}", with_value_of(now, old.trim_end_matches('\r')));
        count += 1;
    }
    let mut file = std::fs::File::create(&full).map_err(|e| format!("{name}: {e}"))?;
    let back: Vec<u8> = lines.concat().chars().map(|c| c as u8).collect();
    file.write_all(&back).map_err(|e| format!("{name}: {e}"))?;
    Ok(count)
}

/// `now` with its quoted value swapped for the one in `old`: only the
/// version goes back, so a comma or comment a run added or removed after it
/// stays and the file still reads. `old` whole when either has no value.
pub fn with_value_of(now: &str, old: &str) -> String {
    match (value_span(now), value_span(old)) {
        (Some((start, end)), Some((old_start, old_end))) => {
            format!(
                "{}{}{}",
                &now[..start],
                &old[old_start..old_end],
                &now[end..]
            )
        }
        _ => old.to_string(),
    }
}

/// The byte span, quotes included, of the quoted value after a version
/// line's `:` or `=`.
fn value_span(line: &str) -> Option<(usize, usize)> {
    let key = if line.trim_start().starts_with('"') {
        // `"version": ...`: past the key's closing quote.
        let open = line.find('"')?;
        open + 1 + line[open + 1..].find('"')? + 1
    } else {
        0
    };
    let sign = key + line[key..].find([':', '='])?;
    let open = sign + line[sign..].find(['"', '\''])?;
    let quote = line[open..].chars().next()?;
    let close = open + 1 + line[open + 1..].find(quote)?;
    Some((open, close + 1))
}

/// From `diff -U0` output: the new side's line numbers (from 1) of the
/// project's own version lines a run changed (`own`), each with the line that
/// was there before. Within a stretch, the removed version lines pair one for
/// one with the added ones; a stretch where the two counts differ is left
/// alone, and so is every line that is not a version line.
pub fn version_hunks(diff: &str, own: &BTreeSet<usize>) -> Vec<(usize, String)> {
    struct Hunk {
        next: usize,
        minus: Vec<String>,
        plus: Vec<usize>,
    }
    let mut out = Vec::new();
    let finish = |hunk: Option<Hunk>, out: &mut Vec<(usize, String)>| {
        if let Some(hunk) = hunk {
            if hunk.minus.len() == hunk.plus.len() {
                for (old, number) in hunk.minus.into_iter().zip(hunk.plus) {
                    if own.contains(&number) {
                        out.push((number, old));
                    }
                }
            }
        }
    };
    let mut hunk: Option<Hunk> = None;
    for line in diff.lines() {
        if let Some(rest) = line.strip_prefix("@@ ") {
            finish(hunk.take(), &mut out);
            // "-a,b +c,d @@": the new side starts at c.
            let start = rest
                .split(' ')
                .find_map(|part| part.strip_prefix('+'))
                .and_then(|part| part.split(',').next())
                .and_then(|n| n.parse::<usize>().ok());
            hunk = start.map(|next| Hunk {
                next,
                minus: Vec::new(),
                plus: Vec::new(),
            });
            continue;
        }
        let Some(hunk) = hunk.as_mut() else {
            continue;
        };
        if let Some(text) = line.strip_prefix('-') {
            if is_version_line(text) {
                hunk.minus.push(text.to_string());
            }
        } else if let Some(text) = line.strip_prefix('+') {
            if is_version_line(text) {
                hunk.plus.push(hunk.next);
            }
            hunk.next += 1;
        } else if line.starts_with(' ') {
            hunk.next += 1;
        }
    }
    finish(hunk, &mut out);
    out
}

/// The line numbers (from 1) of the project's own version lines in a version
/// file, not a dependency's: in JSON the top-level `version` and a lockfile's
/// root entry (`packages[""].version`); in TOML the top level, the `[package]`,
/// `[project]`, `[tool.poetry]` and `[workspace.package]` tables, and in a lockfile the
/// project's own entries: in `Cargo.lock` those with no `source`, in `uv.lock`
/// those whose source is an editable or virtual folder. Any other file: every
/// version line.
pub fn own_version_lines(name: &str, text: &str) -> BTreeSet<usize> {
    let lower = name.to_lowercase();
    if lower.ends_with(".json") {
        json_own_lines(text)
    } else if lower.ends_with(".lock") && text.contains("[[package]]") {
        lock_own_lines(text)
    } else if lower.ends_with(".toml") {
        toml_own_lines(text)
    } else {
        text.lines()
            .enumerate()
            .filter(|(_, line)| is_version_line(line))
            .map(|(i, _)| i + 1)
            .collect()
    }
}

fn toml_own_lines(text: &str) -> BTreeSet<usize> {
    let mut own = BTreeSet::new();
    // Lines before the first table are the project's own.
    let mut in_own = true;
    for (i, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            let table = trimmed.trim_matches(|c| c == '[' || c == ']').trim();
            in_own = !trimmed.starts_with("[[")
                && matches!(
                    table,
                    "package" | "project" | "tool.poetry" | "workspace.package"
                );
        } else if in_own && is_version_line(line) {
            own.insert(i + 1);
        }
    }
    own
}

fn lock_own_lines(text: &str) -> BTreeSet<usize> {
    let mut own = BTreeSet::new();
    let lines: Vec<&str> = text.lines().collect();
    let mut i = 0;
    while i < lines.len() {
        if lines[i].trim() != "[[package]]" {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < lines.len() && !lines[end].trim_start().starts_with('[') {
            end += 1;
        }
        let entry = &lines[start..end];
        // No source (Cargo's own crates), or uv's own: `{ editable = "." }`
        // or `{ virtual = "." }`, and a workspace member's the same way.
        let ours = entry
            .iter()
            .find(|l| l.trim_start().starts_with("source"))
            .is_none_or(|l| l.contains("editable =") || l.contains("virtual ="));
        if ours {
            for (j, line) in entry.iter().enumerate() {
                if is_version_line(line) {
                    own.insert(start + j + 1);
                }
            }
        }
        i = end;
    }
    own
}

/// The lines of `"version"` string values at the top level of a JSON file, or
/// in `packages[""]` (a lockfile's own entry).
fn json_own_lines(text: &str) -> BTreeSet<usize> {
    struct Frame {
        /// The key this object or array sits under in its parent.
        name: String,
        object: bool,
        /// The key whose value comes next.
        key: Option<String>,
        expect_key: bool,
    }
    let mut own = BTreeSet::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut line = 1;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\n' => line += 1,
            '{' | '[' => {
                let name = stack
                    .last()
                    .map(|f| {
                        if f.object {
                            f.key.clone().unwrap_or_default()
                        } else {
                            "[]".into()
                        }
                    })
                    .unwrap_or_default();
                stack.push(Frame {
                    name,
                    object: c == '{',
                    key: None,
                    expect_key: c == '{',
                });
            }
            '}' | ']' => {
                stack.pop();
            }
            ',' => {
                if let Some(top) = stack.last_mut() {
                    if top.object {
                        top.expect_key = true;
                        top.key = None;
                    }
                }
            }
            '"' => {
                let at = line;
                let mut value = String::new();
                while let Some(c) = chars.next() {
                    match c {
                        '\\' => {
                            if let Some(escaped) = chars.next() {
                                value.push(escaped);
                            }
                        }
                        '"' => break,
                        '\n' => {
                            line += 1;
                            value.push(c);
                        }
                        _ => value.push(c),
                    }
                }
                let Some(top) = stack.last_mut() else {
                    continue;
                };
                if top.object && top.expect_key {
                    top.key = Some(value);
                    top.expect_key = false;
                } else if top.object && top.key.as_deref() == Some("version") {
                    let path: Vec<&str> = stack[1..].iter().map(|f| f.name.as_str()).collect();
                    if path.is_empty() || path == ["packages", ""] {
                        own.insert(at);
                    }
                }
            }
            _ => {}
        }
    }
    own
}

/* ---------------------------------------------------- the door and the tool */

/// What the guard needs to answer one run's check.
#[derive(Clone, Debug)]
pub struct CheckJob {
    pub copy: PathBuf,
    pub project: ProjectSettings,
    /// The run's first commit: what the changelog and version lines go back to.
    pub base: String,
}

/// The runs whose checks the door answers.
#[derive(Default)]
pub struct CheckJobs {
    jobs: Mutex<HashMap<String, CheckJob>>,
    /// The boards each run's checks put back, until the run notes them.
    boards: Mutex<HashMap<String, Vec<String>>>,
}

impl CheckJobs {
    pub fn put(&self, run: &str, job: CheckJob) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.insert(run.to_string(), job);
        }
    }

    pub fn remove(&self, run: &str) {
        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.remove(run);
        }
    }

    /// The boards put back by `run`'s checks since this was last asked.
    pub fn take_boards(&self, run: &str) -> Vec<String> {
        self.boards
            .lock()
            .ok()
            .and_then(|mut boards| boards.remove(run))
            .unwrap_or_default()
    }

    /// The check's answer for `run`. A run XSI knows no copy for, or a check
    /// that could not run, never passes.
    pub fn answer(&self, run: &str) -> Value {
        let job = self
            .jobs
            .lock()
            .ok()
            .and_then(|jobs| jobs.get(run).cloned());
        let not_passed = |line: String| json!({ "ok": true, "passed": false, "line": line, "broken": [], "putBack": [] });
        match job {
            None => not_passed(
                "XSI check: XSI knows no copy for this run, so nothing may be committed.".into(),
            ),
            // The commit this answer allows lands on the branch the copy is on.
            Some(job) => match back_on_branch(&job.copy)
                .and_then(|()| put_back_boards(&job.copy, &job.project))
                .and_then(|names| {
                    if let Ok(mut boards) = self.boards.lock() {
                        boards.entry(run.to_string()).or_default().extend(names);
                    }
                    check_copy(&job.copy, &job.project, &job.base)
                }) {
                Ok(result) => result.to_json(),
                Err(why) => not_passed(format!(
                    "XSI check could not run ({why}), so nothing may be committed."
                )),
            },
        }
    }
}

/// Answer the door's `check` calls from `jobs`.
pub fn connect(door: &Door, jobs: Arc<CheckJobs>) {
    door.set_checker(Arc::new(move |run: &str| jobs.answer(run)));
}

/// `<home>/checks/<run>.json`: the door's address and the run's check key,
/// readable by this person only.
pub fn write_check_file(
    home: &Path,
    run: &str,
    door_url: &str,
    key: &str,
) -> std::io::Result<PathBuf> {
    let name: String = run
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let file = home.join("checks").join(format!("{name}.json"));
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temp = file.with_extension("json.tmp");
    let _ = std::fs::remove_file(&temp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&temp)?.write_all(
        json!({ "schema": 1, "door": door_url, "key": key })
            .to_string()
            .as_bytes(),
    )?;
    std::fs::rename(&temp, &file)?;
    Ok(file)
}

/// The quick check the loop runs: `node "<xsi.mjs>" check "<file>"`, quoted so
/// it runs in `cmd /C` and `sh -c` with spaces in either path.
pub fn check_command(tool: &Path, file: &Path) -> String {
    format!("node {} check {}", shell_quote(tool), shell_quote(file))
}

fn shell_quote(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        format!("\"{text}\"")
    } else {
        format!("'{}'", text.replace('\'', r"'\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A secret's text, put together here so no file holds it whole.
    fn joined(parts: &[&str]) -> String {
        parts.concat()
    }

    #[test]
    fn known_keys_are_found_and_near_misses_are_not() {
        let body36 = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
        let found = [
            (
                joined(&["-----BEGIN RSA ", "PRIVATE KEY-----\nabc"]),
                "a private key",
            ),
            (
                joined(&["-----BEGIN OPENSSH ", "PRIVATE KEY-----\r\nabc"]),
                "a private key",
            ),
            (
                joined(&["token = \"gh", "p_", body36, "\""]),
                "a GitHub token",
            ),
            (
                joined(&["github", "_pat_", "11AAAAAAA0123456789_abcdef"]),
                "a GitHub token",
            ),
            (
                joined(&["//registry/:_authToken=np", "m_", body36]),
                "an npm token",
            ),
            (joined(&["key: AK", "IA", "ABCDEFGHIJKLMNOP"]), "an AWS key"),
            (
                joined(&["AI", "za", "SyA-1234567890abcdefghijklmnopqrstu"]),
                "a Google API key",
            ),
            (joined(&["xo", "xb-", "1234567890-abcdef"]), "a Slack token"),
            (
                joined(&["sk", "_live_", "51Habcdefghijklmnop"]),
                "a Stripe live key",
            ),
        ];
        for (text, what) in found {
            assert_eq!(secret_in(text.as_bytes()), Some(what), "{text}");
        }
        let near = [
            joined(&["-----BEGIN ", "PUBLIC KEY-----"]),
            joined(&["gh", "p_", "short"]),
            joined(&["my", "ghp_", body36]),
            joined(&["AK", "IA", "ABCDEFGHIJKLMNO"]),
            joined(&["sk", "_test_", "51Habcdefghijklmnop"]),
            joined(&["pk", "_live_", "51Habcdefghijklmnop"]),
            "version = \"1.0.0\"".to_string(),
        ];
        for text in near {
            assert_eq!(secret_in(text.as_bytes()), None, "{text}");
        }
        let mut binary = vec![0u8, 1, 2];
        binary.extend_from_slice(joined(&["gh", "p_", body36]).as_bytes());
        assert_eq!(secret_in(&binary), None);
    }

    #[test]
    fn a_folder_that_holds_an_off_limits_file_touches_it() {
        let project = ProjectSettings {
            off_limits_files: vec!["src/secret.rs".into(), "keys/".into()],
            ..ProjectSettings::default()
        };
        assert!(touches_off_limits(&project, "src/"));
        assert!(touches_off_limits(&project, "src"));
        assert!(touches_off_limits(&project, "keys/a.pem"));
        assert!(touches_off_limits(&project, "src/secret.rs"));
        assert!(!touches_off_limits(&project, "src/share.js"));
        assert!(!touches_off_limits(&project, "docs/"));
        assert!(!is_off_limits(&project, "src/"));
    }

    #[test]
    fn off_limits_matches_files_and_folders_in_any_case() {
        assert!(under("secrets/a.txt", "secrets/"));
        assert!(under("Secrets\\a.txt", "./secrets"));
        assert!(under("db/schema.sql", "db/schema.sql"));
        assert!(!under("secrets-old/a.txt", "secrets"));
        assert!(!under("a.txt", ""));
    }

    #[test]
    fn a_top_level_toml_version_is_the_projects_own() {
        let text = "name = \"a\"\nversion = \"1.0.0\"\n[deps.b]\nversion = \"2.0.0\"\n";
        assert_eq!(own_version_lines("Project.toml", text), [2].into());
    }

    #[test]
    fn version_lines_are_known_by_their_shape() {
        for yes in [
            "  \"version\": \"1.2.3\",",
            "version = \"0.1.0\"",
            "__version__ = '2.0'",
        ] {
            assert!(is_version_line(yes), "{yes}");
        }
        for no in [
            "\"versions\": [\"1\"]",
            "  \"name\": \"x\",",
            "version_check = true",
            "# version 1.2",
        ] {
            assert!(!is_version_line(no), "{no}");
        }
    }

    #[test]
    fn version_lines_pair_one_for_one_and_other_lines_stay() {
        // A bump with a new line beside it, a dependency's version (not own),
        // and two bumps joined by context lines.
        let diff = "--- a/package.json\n+++ b/package.json\n@@ -3 +3,2 @@\n-  \"version\": \"1.0.0\",\n+  \"version\": \"1.1.0\",\n+  \"type\": \"module\",\n@@ -20,2 +21,2 @@\n-      \"version\": \"2.0.0\",\n-      \"resolved\": \"a\",\n+      \"version\": \"2.1.0\",\n+      \"resolved\": \"b\",\n@@ -30,3 +31,3 @@\n-version = \"1\"\n+version = \"2\"\n b\n-version = \"3\"\n+version = \"4\"\n";
        let own: BTreeSet<usize> = [3, 31, 33].into_iter().collect();
        assert_eq!(
            version_hunks(diff, &own),
            vec![
                (3, "  \"version\": \"1.0.0\",".to_string()),
                (31, "version = \"1\"".to_string()),
                (33, "version = \"3\"".to_string()),
            ]
        );
    }

    #[test]
    fn only_the_version_goes_back_and_the_line_keeps_its_comma() {
        assert_eq!(
            with_value_of("  \"version\": \"1.1.0\",", "  \"version\": \"1.0.0\""),
            "  \"version\": \"1.0.0\","
        );
        assert_eq!(
            with_value_of("version = \"0.3.0\" # bumped", "version = \"0.2.0\""),
            "version = \"0.2.0\" # bumped"
        );
        assert_eq!(
            with_value_of("__version__ = '2.0'", "__version__ = '1.9'"),
            "__version__ = '1.9'"
        );
    }

    #[test]
    fn a_uv_lock_knows_the_projects_own_entry() {
        let text = "version = 1\n\n[[package]]\nname = \"app\"\nversion = \"0.2.0\"\nsource = { editable = \".\" }\n\n[[package]]\nname = \"tool\"\nversion = \"0.1.0\"\nsource = { virtual = \"tools/tool\" }\n\n[[package]]\nname = \"httpx\"\nversion = \"0.27.0\"\nsource = { registry = \"https://pypi.org/simple\" }\n";
        assert_eq!(own_version_lines("uv.lock", text), BTreeSet::from([5, 10]));
    }

    #[test]
    fn only_the_projects_own_version_lines_count() {
        let lock = "{\n  \"name\": \"app\",\n  \"version\": \"1.0.0\",\n  \"packages\": {\n    \"\": {\n      \"version\": \"1.0.0\"\n    },\n    \"node_modules/a\": {\n      \"version\": \"2.0.0\"\n    }\n  }\n}\n";
        assert_eq!(
            own_version_lines("package-lock.json", lock),
            [3, 6].into_iter().collect()
        );
        let cargo = "[package]\nname = \"app\"\nversion = \"1.0.0\"\n\n[dependencies.serde]\nversion = \"1\"\n\n[workspace.package]\nversion = \"2.0.0\"\n";
        assert_eq!(
            own_version_lines("Cargo.toml", cargo),
            [3, 9].into_iter().collect()
        );
        let cargo_lock = "[[package]]\nname = \"app\"\nversion = \"1.0.0\"\ndependencies = [\n \"serde\",\n]\n\n[[package]]\nname = \"serde\"\nversion = \"1.0.1\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n";
        assert_eq!(
            own_version_lines("Cargo.lock", cargo_lock),
            [3].into_iter().collect()
        );
        assert_eq!(
            own_version_lines("app/__init__.py", "__version__ = \"1.0\"\n"),
            [1].into_iter().collect()
        );
    }

    #[test]
    fn renames_and_deletions_read_from_name_status() {
        let raw =
            b"M\0a.txt\0R087\0secrets/key.txt\0public/key.txt\0D\0old.txt\0A\0dir name/new.txt\0";
        let changed = parse_name_status(raw);
        assert_eq!(changed.len(), 4);
        assert_eq!(changed[1].old_path.as_deref(), Some("secrets/key.txt"));
        assert_eq!(changed[1].path, "public/key.txt");
        assert!(changed[2].deleted);
        assert_eq!(changed[3].path, "dir name/new.txt");
    }

    #[test]
    fn the_line_names_the_first_broken_rule() {
        let result = GuardResult {
            broken: vec![
                Broken {
                    file: ".env".into(),
                    rule: Rule::SecretName("an environment file"),
                },
                Broken {
                    file: "big.bin".into(),
                    rule: Rule::TooBig,
                },
            ],
            put_back: vec![PutBack {
                file: "package.json".into(),
                lines: 1,
            }],
        };
        let line = result.line();
        assert!(
            line.starts_with("XSI check: .env looks like an environment file"),
            "{line}"
        );
        assert!(
            line.contains("1 more") && line.contains("package.json"),
            "{line}"
        );
        assert_eq!(GuardResult::default().line(), "XSI check passed.");
        assert_eq!(result.to_json()["passed"], false);
    }

    #[test]
    fn the_command_quotes_both_paths() {
        let command = check_command(Path::new("/x y/xsi.mjs"), Path::new("/a b/c.json"));
        if cfg!(windows) {
            assert_eq!(command, "node \"/x y/xsi.mjs\" check \"/a b/c.json\"");
        } else {
            assert_eq!(command, "node '/x y/xsi.mjs' check '/a b/c.json'");
        }
    }
}
