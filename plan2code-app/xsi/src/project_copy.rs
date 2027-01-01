//! XSI's lasting copy of a project: a git worktree at
//! `<copies folder>/<project>` holding the `XSI` branch. Made, rebuilt, moved
//! and cleaned here, with the hand-picked ignored files copied in and the
//! setup command run before each run. Nothing here uses the stash (it is
//! shared with the person's folder) or writes into the person's folder beyond
//! git's own records of the worktree, the branch and `refs/xsi/`.

use std::collections::BTreeSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use plan2code_app_lib::{board_files, loop_tools};

use crate::git::{self, GitError, Options};
use crate::guard::link_leaves;
use crate::project_check::{inside, same_folder, BRANCH, BRANCH_MARK};
use crate::settings::{save_app, AppSettings, ProjectSettings};

/// Why the copy is locked: git never prunes, moves or deletes it by itself.
pub const LOCK_REASON: &str = "XSI's copy of this project";
/// The longest a setup command may take.
pub const SETUP_LIMIT: Duration = Duration::from_secs(30 * 60);
/// How many of a failed setup command's last lines are kept.
pub const SETUP_LINES: usize = 15;
/// Where one check's name goes in the single-check command.
pub const TEST_PLACEHOLDER: &str = "{test}";
/// Who XSI's own side commits (saved unfinished work) are made by.
const XSI_NAME: &str = "XSI";
const XSI_EMAIL: &str = "xsi@localhost";

/// One project's copy: whose it is and where it lives.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CopyOf {
    /// The project's folder name under `projects/`.
    pub name: String,
    /// The person's own folder.
    pub folder: PathBuf,
    pub main_branch: String,
    /// The folder that holds every copy.
    pub copies: PathBuf,
}

impl CopyOf {
    pub fn new(home: &Path, app: &AppSettings, name: &str, project: &ProjectSettings) -> CopyOf {
        CopyOf {
            name: name.to_string(),
            folder: project.folder.clone(),
            main_branch: project.main_branch.clone(),
            copies: app.copies_folder(home),
        }
    }

    /// `<copies folder>/<project>`.
    pub fn path(&self) -> PathBuf {
        self.copies.join(&self.name)
    }

    /// Where this project's saved unfinished work goes.
    pub fn unfinished_ref(&self, run: &str) -> String {
        format!(
            "refs/xsi/{}/unfinished/{}",
            ref_part(&self.name),
            ref_part(run)
        )
    }
}

/// A name made safe as one part of a ref: letters, digits, `-` and `_` only,
/// never a dot, so it can never meet `BRANCH_MARK`.
pub fn ref_part(text: &str) -> String {
    let part: String = text
        .chars()
        .map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '-' | '_' => c,
            _ => '-',
        })
        .collect();
    if part.is_empty() {
        "-".into()
    } else {
        part
    }
}

/// One entry of `git worktree list`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Worktree {
    pub path: PathBuf,
    pub head: Option<String>,
    /// The branch's short name, when one is checked out.
    pub branch: Option<String>,
    pub locked: bool,
    pub prunable: bool,
}

/// Every worktree of the repository at `folder`, the main one first; none when
/// git fails. Nothing may be deleted on its word: see [`listed_worktrees`].
pub fn worktrees(folder: &Path) -> Vec<Worktree> {
    listed_worktrees(folder).unwrap_or_default()
}

/// [`worktrees`], a git that fails being an error and never "there are none".
fn listed_worktrees(folder: &Path) -> Result<Vec<Worktree>, String> {
    git::git(folder, &["worktree", "list", "--porcelain", "-z"])
        .map(|out| parse_worktrees(&out.stdout))
        .map_err(said)
}

pub fn parse_worktrees(bytes: &[u8]) -> Vec<Worktree> {
    let mut all = Vec::new();
    let mut current: Option<Worktree> = None;
    for field in bytes.split(|b| *b == 0) {
        let field = String::from_utf8_lossy(field);
        if field.is_empty() {
            all.extend(current.take());
            continue;
        }
        let (key, value) = field.split_once(' ').unwrap_or((&field, ""));
        match key {
            "worktree" => {
                all.extend(current.take());
                current = Some(Worktree {
                    path: PathBuf::from(value),
                    ..Worktree::default()
                });
            }
            "HEAD" => {
                if let Some(tree) = current.as_mut() {
                    tree.head = Some(value.to_string());
                }
            }
            "branch" => {
                if let Some(tree) = current.as_mut() {
                    tree.branch = Some(value.strip_prefix("refs/heads/").unwrap_or(value).into());
                }
            }
            "locked" => {
                if let Some(tree) = current.as_mut() {
                    tree.locked = true;
                }
            }
            "prunable" => {
                if let Some(tree) = current.as_mut() {
                    tree.prunable = true;
                }
            }
            _ => {}
        }
    }
    all.extend(current);
    all
}

fn said(error: GitError) -> String {
    error.to_string()
}

/* --------------------------------------------------------------- the copy */

/// Make the copy, or find it ready: a locked worktree at `copy.path()` holding
/// `XSI`, made from main when the branch is new. A copy whose folder is gone
/// is pruned first; one moved by hand is repaired. A copy found on another
/// branch is left as it is, for `clean` to save and put back.
pub fn make_copy(copy: &CopyOf) -> Result<PathBuf, String> {
    let path = copy.path();
    std::fs::create_dir_all(&copy.copies)
        .map_err(|e| format!("{} could not be made: {e}", copy.copies.display()))?;
    repair_if_moved(copy);
    let mut trees = listed_worktrees(&copy.folder)?;
    // Records of copies whose folders are gone: XSI's own at this place, or
    // any that still holds the branch.
    let gone: Vec<&Worktree> = trees
        .iter()
        .filter(|tree| !tree.path.exists())
        .filter(|tree| same_folder(&tree.path, &path) || tree.branch.as_deref() == Some(BRANCH))
        .collect();
    if !gone.is_empty() {
        // Each record on its own: a repository-wide prune would also drop the
        // person's own worktrees whose folders are away (an unplugged drive).
        for tree in gone {
            forget_worktree(&copy.folder, &tree.path)?;
        }
        trees = listed_worktrees(&copy.folder)?;
    }
    let ours = trees
        .iter()
        .find(|tree| same_folder(&tree.path, &path))
        .cloned();
    // The project folder moved, or the copy's `.git` is gone: the copy no
    // longer finds its repository, and git in it might find another one above.
    if ours.is_some() && !has_git_file(copy)? {
        return Err(format!(
            "{} is empty and git could not repair it. Delete the folder, then try again.",
            path.display()
        ));
    }
    match ours {
        Some(tree) => {
            // A copy an agent left on another branch is put back by `clean`,
            // after its unfinished work is saved: nothing is thrown away here.
            if !tree.locked {
                lock(&copy.folder, &path)?;
            }
        }
        None => {
            if path.exists() {
                return Err(format!(
                    "{} is in the way and is not XSI's copy. Move it somewhere else, then try again.",
                    path.display()
                ));
            }
            if let Some(other) = worktrees(&copy.folder)
                .into_iter()
                .find(|tree| tree.branch.as_deref() == Some(BRANCH))
            {
                // An older copy of XSI's own: nobody works in it, so checking
                // out another branch there is no advice.
                if other
                    .path
                    .parent()
                    .is_some_and(|parent| same_folder(parent, &copy.copies))
                {
                    return Err(format!(
                        "An older copy of XSI's, {}, still holds the {BRANCH} branch. This happens when a project's folder was renamed or moved: put it back under its old name, or move out of that copy what you want to keep, delete it, then try again.",
                        other.path.display()
                    ));
                }
                return Err(format!(
                    "The {BRANCH} branch is checked out in {}. Check out another branch there, then try again.",
                    other.path.display()
                ));
            }
            let exists = git::yes(
                &copy.folder,
                &[
                    "rev-parse",
                    "--verify",
                    "-q",
                    &format!("refs/heads/{BRANCH}"),
                ],
            )
            .map_err(said)?;
            let mut args: Vec<std::ffi::OsString> =
                ["worktree", "add", "--lock", "--reason", LOCK_REASON]
                    .iter()
                    .map(Into::into)
                    .collect();
            if exists {
                args.push(path.as_os_str().to_owned());
                args.push(BRANCH.into());
            } else {
                args.extend(["--no-track".into(), "-b".into(), BRANCH.into()]);
                args.push(path.as_os_str().to_owned());
                args.push(format!("refs/heads/{}", copy.main_branch).into());
            }
            git::fill(&copy.folder, &args).map_err(said)?;
        }
    }
    mark_branch(&copy.folder);
    Ok(path)
}

/// Make sure the copy at `path` is on the `XSI` branch before anything there
/// commits or moves a branch: an agent may have switched it to another one, and
/// that branch may be the person's. A switch that changed no commit (a new
/// branch made where `XSI` stands) is taken back, the files as they are. Any
/// other is an error, and every other branch stays where it is.
pub fn back_on_branch(path: &Path) -> Result<(), String> {
    let own = format!("refs/heads/{BRANCH}");
    let on = git::text(path, &["symbolic-ref", "-q", "HEAD"]).ok();
    if on.as_deref() == Some(own.as_str()) {
        return Ok(());
    }
    let commit = |name: &str| git::text(path, &["rev-parse", "--verify", "-q", name]).ok();
    let head = commit("HEAD");
    if head.is_some() && head == commit(&own) {
        return git::git(path, &["symbolic-ref", "HEAD", &own])
            .map(|_| ())
            .map_err(said);
    }
    Err(format!(
        "the copy was switched from the {BRANCH} branch to {}. Work only on the branch the copy is on; never switch to another or make one.",
        on.as_deref()
            .map_or("a commit on no branch", |on| on.trim_start_matches("refs/heads/"))
    ))
}

/// A copy moved to its place by hand: tell git where it is now, before any old
/// record of it is pruned (a pruned record cannot be repaired).
fn repair_if_moved(copy: &CopyOf) {
    let path = copy.path();
    let listed = worktrees(&copy.folder)
        .iter()
        .any(|tree| same_folder(&tree.path, &path));
    if path.join(".git").is_file() && !listed {
        let _ = git::git(
            &copy.folder,
            &["worktree".as_ref(), "repair".as_ref(), path.as_os_str()],
        );
    }
}

/// Write the mark that says XSI made this repository's `XSI` branch, so a
/// project removed and added again still knows the branch as its own.
fn mark_branch(folder: &Path) {
    let _ = git::git(
        folder,
        &["update-ref", BRANCH_MARK, &format!("refs/heads/{BRANCH}")],
    );
}

fn lock(folder: &Path, path: &Path) -> Result<(), String> {
    match git::git(
        folder,
        &[
            "worktree".as_ref(),
            "lock".as_ref(),
            "--reason".as_ref(),
            LOCK_REASON.as_ref(),
            path.as_os_str(),
        ],
    ) {
        Ok(_) => Ok(()),
        Err(error) if error.stderr().contains("already locked") => Ok(()),
        Err(error) => Err(said(error)),
    }
}

/// Drop git's record of the worktree at `path`, whose folder is gone, and
/// nothing else: never `git worktree prune`.
fn forget_worktree(folder: &Path, path: &Path) -> Result<(), String> {
    git::git(
        folder,
        &[
            "worktree".as_ref(),
            "remove".as_ref(),
            // Twice: the copy's record is locked.
            "--force".as_ref(),
            "--force".as_ref(),
            path.as_os_str(),
        ],
    )
    .map(|_| ())
    .map_err(said)
}

fn unlock(folder: &Path, path: &Path) {
    let _ = git::git(
        folder,
        &["worktree".as_ref(), "unlock".as_ref(), path.as_os_str()],
    );
}

/// What `rebuild_copy` did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rebuilt {
    /// The ref unfinished work was saved under, when there was any.
    pub saved: Option<String>,
}

/// Save the copy's unfinished work, delete the folder and make it again.
/// Commits on the branch stay; installed packages go with the folder.
pub fn rebuild_copy(copy: &CopyOf) -> Result<Rebuilt, String> {
    let rebuilt = remove_copy(copy)?;
    make_copy(copy)?;
    Ok(rebuilt)
}

/// Delete the copy and git's record of it, its unfinished work saved first.
/// No branch is touched.
pub fn remove_copy(copy: &CopyOf) -> Result<Rebuilt, String> {
    let label = format!("rebuild-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    remove_copy_saving_as(copy, &label)
}

/// [`remove_copy`], the unfinished work saved under `label`.
pub fn remove_copy_saving_as(copy: &CopyOf, label: &str) -> Result<Rebuilt, String> {
    let path = copy.path();
    let mut rebuilt = Rebuilt::default();
    // A copy moved here by hand is still the copy: save its work first.
    repair_if_moved(copy);
    let listed = match listed_worktrees(&copy.folder) {
        Ok(listed) => listed,
        // No copy on disk, so nothing to lose: a project whose folder is gone
        // can still be removed.
        Err(_) if nothing_at(&path) => return Ok(rebuilt),
        Err(_) if !copy.folder.is_dir() => {
            return Err(format!(
                "The project's folder {} is not there, so unfinished work in XSI's copy cannot be saved. If you renamed or moved the folder, put it back and try again. Or delete the copy {} yourself, then try again.",
                copy.folder.display(),
                path.display()
            ))
        }
        Err(why) => return Err(why),
    };
    let registered = listed
        .into_iter()
        .any(|tree| same_folder(&tree.path, &path));
    if registered && path.exists() && has_git_file(copy)? {
        rebuilt.saved = save_unfinished(copy, label)?;
    }
    if registered {
        unlock(&copy.folder, &path);
        // The folder goes first, by XSI itself: `git worktree remove` before
        // Git for Windows 2.54 deletes through a junction in it.
        remove_copy_folder(copy)?;
        forget_worktree(&copy.folder, &path)?;
    } else if path.join(".git").is_file() {
        // Another repository's worktree there is the person's.
        if !worktree_of(&copy.folder, &path) {
            return Err(format!(
                "{} is in the way and is not XSI's copy. Move it somewhere else, then try again.",
                path.display()
            ));
        }
        // A copy git forgot (the project was cloned again in its place): git
        // cannot save its files, so a folder that holds any stays.
        if !holds_only_git_file(&path)? {
            return Err(cannot_be_saved(&path));
        }
        remove_copy_folder(copy)?;
    }
    Ok(rebuilt)
}

fn nothing_at(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
}

/// Whether the copy at `path` holds anything to lose; one that cannot be read
/// counts as if it does.
pub fn holds_files(path: &Path) -> bool {
    !nothing_at(path) && !holds_only_git_file(path).unwrap_or(false)
}

/// Whether nothing but a `.git` is in the folder at `path`.
fn holds_only_git_file(path: &Path) -> Result<bool, String> {
    let read = || -> std::io::Result<bool> {
        for entry in std::fs::read_dir(path)? {
            if entry?.file_name() != ".git" {
                return Ok(false);
            }
        }
        Ok(true)
    };
    read().map_err(|e| format!("{} could not be read: {e}", path.display()))
}

fn cannot_be_saved(path: &Path) -> String {
    format!(
        "{} is no longer a working copy git knows, so the files in it cannot be saved. Move out what you want to keep, delete the folder, then try again.",
        path.display()
    )
}

/// Whether the worktree at `path` belongs to the repository at `folder`: its
/// `.git` file names a folder under that repository's `worktrees/`.
fn worktree_of(folder: &Path, path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path.join(".git")) else {
        return false;
    };
    let Some(gitdir) = text
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|dir| !dir.is_empty())
    else {
        return false;
    };
    let gitdir = path.join(gitdir);
    let Ok(common) = git::text(
        folder,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ) else {
        return false;
    };
    gitdir
        .parent()
        .is_some_and(|parent| same_folder(parent, &PathBuf::from(common).join("worktrees")))
}

/// Delete the copy's folder, only ever one inside the copies folder and never
/// the person's own.
fn remove_copy_folder(copy: &CopyOf) -> Result<(), String> {
    let path = copy.path();
    if !inside(&path, &copy.copies) || same_folder(&path, &copy.folder) {
        return Err(format!("{} is not a copy XSI may delete.", path.display()));
    }
    // `.git` goes last: without it a folder deleted halfway (a file held open)
    // is no copy of anything, and the next try could neither save nor delete it.
    let delete = || {
        for entry in std::fs::read_dir(&path)? {
            let entry = entry?;
            if entry.file_name() != ".git" {
                remove_any(&entry.path())?;
            }
        }
        remove_any(&path.join(".git"))?;
        std::fs::remove_dir(&path)
    };
    match delete() {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !path.exists() => Ok(()),
        Err(e) => Err(format!("{} could not be deleted: {e}", path.display())),
    }
}

/// Delete a file, a folder with all in it, or a link itself (never what it
/// points to). Nothing there is fine.
fn remove_any(at: &Path) -> std::io::Result<()> {
    let removed = match std::fs::symlink_metadata(at) {
        // On Windows a folder link or a junction needs `remove_dir`.
        Ok(meta) if meta.file_type().is_symlink() => {
            std::fs::remove_file(at).or_else(|_| std::fs::remove_dir(at))
        }
        Ok(meta) if meta.is_dir() => std::fs::remove_dir_all(at),
        Ok(_) => std::fs::remove_file(at),
        Err(e) => Err(e),
    };
    match removed {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Whether the copy git lists still has the `.git` file that makes it one,
/// written again when it is gone (a delete that stopped halfway, an agent that
/// removed it). False for an empty folder; an error when files are left that
/// cannot be saved, so none is deleted unsaved.
fn has_git_file(copy: &CopyOf) -> Result<bool, String> {
    let path = copy.path();
    let there = || path.join(".git").is_file() && worktree_of(&copy.folder, &path);
    if there() {
        return Ok(true);
    }
    let _ = git::git(
        &copy.folder,
        &["worktree".as_ref(), "repair".as_ref(), path.as_os_str()],
    );
    if there() {
        return Ok(true);
    }
    let mut entries = std::fs::read_dir(&path)
        .map_err(|e| format!("{} could not be read: {e}", path.display()))?;
    if entries.next().is_none() {
        return Ok(false);
    }
    Err(cannot_be_saved(&path))
}

/// Move every copy to `new_folder` and save the setting. Refused while a run
/// is going; a failure puts back the copies already moved. On success, the
/// old folders that were copied but could not be deleted, one sentence each:
/// the copies themselves moved.
pub fn move_copies(
    home: &Path,
    app: &mut AppSettings,
    copies: &[CopyOf],
    new_folder: &Path,
    run_going: bool,
) -> Result<Vec<String>, String> {
    if run_going {
        return Err("The copies cannot move while a run is going. Try again when it ends.".into());
    }
    std::fs::create_dir_all(new_folder)
        .map_err(|e| format!("{} could not be made: {e}", new_folder.display()))?;
    let mut moved: Vec<(&CopyOf, PathBuf, PathBuf)> = Vec::new();
    let mut left_behind = Vec::new();
    let mut failure = None;
    for copy in copies {
        let from = copy.path();
        if !from.exists() {
            continue;
        }
        let to = new_folder.join(&copy.name);
        if to.exists() {
            failure = Some(format!("{} is already there.", to.display()));
            break;
        }
        match move_worktree(&copy.folder, &from, &to) {
            Ok(note) => {
                left_behind.extend(note);
                moved.push((copy, from, to));
            }
            Err(error) => {
                failure = Some(format!("{} could not move: {error}", from.display()));
                break;
            }
        }
    }
    // Each copy already moved goes back; what could not, one sentence each,
    // then each copy that went back but left a folder to delete by hand.
    let put_back = |moved: Vec<(&CopyOf, PathBuf, PathBuf)>| -> String {
        let mut stuck = Vec::new();
        let mut leftovers = Vec::new();
        for (copy, from, to) in moved.into_iter().rev() {
            if from.exists() {
                // A folder left at the old place (one that could not be
                // deleted): moving back would land the copy inside it.
                stuck.push(format!(
                    "{} is still at {}: {} is in the way.",
                    copy.name,
                    to.display(),
                    from.display()
                ));
                continue;
            }
            match move_worktree(&copy.folder, &to, &from) {
                // Back at the old place; only the new folder may be left.
                Ok(note) => leftovers.extend(note),
                Err(error) => stuck.push(format!(
                    "{} is still at {}: {error}",
                    copy.name,
                    to.display()
                )),
            }
        }
        let mut message = if stuck.is_empty() {
            "Every copy was left where it was.".to_string()
        } else {
            format!("Not every copy could go back. {}", stuck.join(" "))
        };
        for note in leftovers {
            message.push(' ');
            message.push_str(&note);
        }
        message
    };
    if let Some(failure) = failure {
        let back = put_back(moved);
        return Err(format!("{failure} {back}"));
    }
    let before = app.copies_folder.replace(new_folder.to_path_buf());
    if let Err(error) = save_app(home, app) {
        // The setting still names the old place, so the copies go back there.
        app.copies_folder = before;
        let back = put_back(moved);
        return Err(format!("The new place could not be saved: {error} {back}"));
    }
    Ok(left_behind)
}

/// Move one locked copy: `git worktree move`, or, where that cannot rename
/// the folder (another drive), a copy of the folder that git is told about
/// before the old one is deleted. Locked again at whichever place it ends at.
/// `Ok(Some(note))`: moved, but the old folder could not be deleted.
fn move_worktree(folder: &Path, from: &Path, to: &Path) -> Result<Option<String>, String> {
    unlock(folder, from);
    let moved = git::git(
        folder,
        &[
            "worktree".as_ref(),
            "move".as_ref(),
            from.as_os_str(),
            to.as_os_str(),
        ],
    );
    let result = match moved {
        Ok(_) => Ok(None),
        Err(error) if !to.exists() => move_by_copy(folder, from, to)
            .map_err(|why| format!("{error}; copying it there failed too: {why}")),
        Err(error) => Err(error.to_string()),
    };
    let _ = lock(folder, if result.is_ok() { to } else { from });
    result
}

/// Copy the worktree at `from` to `to`, repair git's record of it, then delete
/// `from`. On a failure `to` is deleted and `from` is left as it was. Once git
/// lists `to` the copy has moved: an old folder that cannot be deleted then
/// comes back as `Ok(Some(note))`, never as a failure.
pub fn move_by_copy(folder: &Path, from: &Path, to: &Path) -> Result<Option<String>, String> {
    let attempt = (|| {
        copy_tree(from, to)?;
        git::git(
            folder,
            &["worktree".as_ref(), "repair".as_ref(), to.as_os_str()],
        )
        .map_err(said)?;
        let listed = worktrees(folder)
            .iter()
            .any(|tree| same_folder(&tree.path, to));
        if listed {
            Ok(())
        } else {
            Err(format!("git does not list {} after the copy", to.display()))
        }
    })();
    match attempt {
        Ok(()) => Ok(std::fs::remove_dir_all(from).err().map(|e| {
            format!(
                "{} moved to {}, but its old folder could not be deleted ({e}). Delete it by hand.",
                from.display(),
                to.display()
            )
        })),
        Err(why) => {
            let _ = std::fs::remove_dir_all(to);
            // The record may point at `to` by now: point it back.
            let _ = git::git(
                folder,
                &["worktree".as_ref(), "repair".as_ref(), from.as_os_str()],
            );
            Err(why)
        }
    }
}

/// Copy a folder with everything in it, links as links (on Windows a
/// junction as a junction). A link that points into the folder by its full
/// path points to the same place in the new one.
fn copy_tree(from: &Path, to: &Path) -> Result<(), String> {
    copy_tree_in(from, to, from, to)
}

fn copy_tree_in(from: &Path, to: &Path, top_from: &Path, top_to: &Path) -> Result<(), String> {
    let fail = |path: &Path, e: std::io::Error| format!("{}: {e}", path.display());
    std::fs::create_dir_all(to).map_err(|e| fail(to, e))?;
    for entry in std::fs::read_dir(from).map_err(|e| fail(from, e))? {
        let entry = entry.map_err(|e| fail(from, e))?;
        let (source, target) = (entry.path(), to.join(entry.file_name()));
        let kind = entry.file_type().map_err(|e| fail(&source, e))?;
        if kind.is_symlink() {
            let points = std::fs::read_link(&source).map_err(|e| fail(&source, e))?;
            let points = repointed(&points, top_from, top_to);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&points, &target).map_err(|e| fail(&target, e))?;
            #[cfg(windows)]
            {
                let made = if is_junction(&source) {
                    make_junction(&points, &target)
                } else if source.is_dir() {
                    std::os::windows::fs::symlink_dir(&points, &target)
                } else {
                    std::os::windows::fs::symlink_file(&points, &target)
                };
                made.map_err(|e| fail(&target, e))?;
            }
        } else if kind.is_dir() {
            copy_tree_in(&source, &target, top_from, top_to)?;
        } else {
            std::fs::copy(&source, &target).map_err(|e| fail(&source, e))?;
        }
    }
    Ok(())
}

/// `points` moved from under `from` to under `to`, when it is a full path into
/// `from`; any other target as it was (a relative one keeps working).
pub fn repointed(points: &Path, from: &Path, to: &Path) -> PathBuf {
    if !points.is_absolute() {
        return points.to_path_buf();
    }
    // `\\?\C:\x` (how Windows hands back a junction's target) as `C:/x`.
    let plain = |p: &Path| {
        let text = p.to_string_lossy().replace('\\', "/");
        text.strip_prefix("//?/").unwrap_or(&text).to_string()
    };
    let fold = |text: &str| {
        if cfg!(windows) || cfg!(target_os = "macos") {
            text.to_ascii_lowercase()
        } else {
            text.to_string()
        }
    };
    let (target, top) = (plain(points), plain(from));
    let top = top.trim_end_matches('/');
    if fold(&target) == fold(top) {
        return to.to_path_buf();
    }
    let lead = format!("{top}/");
    if fold(&target).starts_with(&fold(&lead)) {
        let rest = &target[lead.len()..];
        return rest
            .split('/')
            .filter(|part| !part.is_empty())
            .fold(to.to_path_buf(), |path, part| path.join(part));
    }
    points.to_path_buf()
}

/// Whether `path` is a junction (a mount point), not a symbolic link: the two
/// look alike to the standard library.
#[cfg(windows)]
fn is_junction(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        FindClose, FindFirstFileW, FILE_ATTRIBUTE_REPARSE_POINT, WIN32_FIND_DATAW,
    };
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` ends in a NUL and `data` is written by the call alone.
    unsafe {
        let mut data: WIN32_FIND_DATAW = std::mem::zeroed();
        let found = FindFirstFileW(wide.as_ptr(), &mut data);
        if found == INVALID_HANDLE_VALUE {
            return false;
        }
        FindClose(found);
        data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            && data.dwReserved0 == IO_REPARSE_TAG_MOUNT_POINT
    }
}

/// Only Windows has junctions; git takes every other link as a file.
#[cfg(not(windows))]
fn is_junction(_: &Path) -> bool {
    false
}

/// The junction on the way to `relative` (or at it) that leads out of
/// `folder`, as a path in `folder`. Git on Windows takes a junction as an
/// ordinary folder: it lists, adds and, on a reset, deletes the files behind
/// it, wherever they are.
pub fn link_out(folder: &Path, relative: &str) -> Option<String> {
    let mut so_far = String::new();
    for part in relative.split('/').filter(|p| !p.is_empty()) {
        if !so_far.is_empty() {
            so_far.push('/');
        }
        so_far.push_str(part);
        let at = folder.join(&so_far);
        if is_junction(&at) && link_leaves(folder, &at) {
            return Some(so_far);
        }
    }
    None
}

/// Remove every junction leading out of `folder` that git would follow: one on
/// the way to a file of the index, of `commits`, or a new one. Only the link
/// goes, never a file behind it. Called before each command that puts files
/// back, which would delete or write through it. An ignored link no listed
/// file is behind (a linked package) stays, unless it is in a folder that
/// stands where a commit has a file: git deletes that folder whole. The links
/// removed.
pub fn cut_links_out(folder: &Path, commits: &[&str]) -> Result<Vec<String>, String> {
    if !cfg!(windows) {
        return Ok(Vec::new());
    }
    let listed = git::git(
        folder,
        &["ls-files", "-z", "-c", "-o", "--exclude-standard"],
    )
    .map_err(said)?;
    let mut files = git::split_z(&listed.stdout);
    let mut of_commits = BTreeSet::new();
    for commit in commits {
        // A name that is no commit yet has no files.
        if let Ok(out) = git::git(folder, &["ls-tree", "-r", "-z", commit]) {
            for entry in git::split_z(&out.stdout) {
                let Some((kind, name)) = entry.split_once('\t') else {
                    continue;
                };
                // Not a submodule, whose folder is a folder in the commit too.
                if kind.contains(" blob ") {
                    of_commits.insert(name.to_string());
                }
                files.push(name.to_string());
            }
        }
    }
    // Each folder is looked at once, and a file only for a repository behind
    // the link, which git lists by the link's own name.
    let mut places: BTreeSet<&str> = BTreeSet::new();
    for file in &files {
        match file.trim_end_matches('/').rsplit_once('/') {
            Some((parent, _)) if !file.ends_with('/') => places.insert(parent),
            _ => places.insert(file.as_str()),
        };
    }
    let mut cut = Vec::new();
    let mut remove = |link: String| {
        // Removes a junction itself; a real folder with files is refused.
        std::fs::remove_dir(folder.join(&link))
            .map_err(|e| format!("The link {link} could not be removed: {e}"))?;
        plan2code_app_lib::log::line(&format!(
            "XSI: removed the link {link}, which led out of {}",
            folder.display()
        ));
        cut.push(link);
        Ok::<(), String>(())
    };
    for place in places {
        while let Some(link) = link_out(folder, place) {
            remove(link)?;
        }
    }
    // The links on the way are gone, so these are folders of the copy itself.
    for file in of_commits {
        if std::fs::symlink_metadata(folder.join(&file)).is_ok_and(|m| m.is_dir()) {
            let mut inside = Vec::new();
            links_within(folder, &file, &mut inside)?;
            for link in inside {
                remove(link)?;
            }
        }
    }
    Ok(cut)
}

/// Every junction in the folder `at` (a path in `folder`) that leads out of
/// `folder`, ignored ones too. No link is followed.
fn links_within(folder: &Path, at: &str, found: &mut Vec<String>) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("{at} could not be read: {e}");
    for entry in std::fs::read_dir(folder.join(at)).map_err(fail)? {
        let entry = entry.map_err(fail)?;
        let name = format!("{at}/{}", entry.file_name().to_string_lossy());
        if is_junction(&entry.path()) {
            if link_leaves(folder, &entry.path()) {
                found.push(name);
            }
        } else if entry.file_type().map_err(fail)?.is_dir() {
            links_within(folder, &name, found)?;
        }
    }
    Ok(())
}

/// Make a junction at `at` to the folder `points`, as `mklink /J` does: no
/// developer mode or administrator needed, unlike a symbolic link.
#[cfg(windows)]
fn make_junction(points: &Path, at: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    let plain = |p: &Path| {
        let text = p.to_string_lossy().into_owned();
        text.strip_prefix(r"\\?\")
            .map(str::to_string)
            .unwrap_or(text)
    };
    let out = std::process::Command::new("cmd")
        .arg("/D")
        .arg("/C")
        // As typed, so the quotes reach `mklink` untouched.
        .raw_arg(format!("mklink /J \"{}\" \"{}\"", plain(at), plain(points)))
        .stdin(std::process::Stdio::null())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()?;
    if out.status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        ))
    }
}

/* --------------------------------------------------------------- cleaning */

/// How long a git command still going in the copy gets to let go of the index.
const LOCK_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Remove the `index.lock` a git command ended midway left in the copy, which
/// makes every later checkout and reset fail. Only for a caller that has the
/// copy to itself, its agent ended; and only the copy's own lock, never the
/// project's.
pub fn drop_stale_lock(copy: &CopyOf) -> Result<(), String> {
    let path = copy.path();
    // A worktree's `.git` is a file; a folder would be a repository itself.
    if !path.join(".git").is_file() {
        return Ok(());
    }
    let lock = git::text(&path, &["rev-parse", "--git-path", "index.lock"]).map_err(said)?;
    let lock = path.join(lock);
    let until = std::time::Instant::now() + LOCK_GRACE;
    while lock.exists() {
        if std::time::Instant::now() >= until {
            return std::fs::remove_file(&lock)
                .map_err(|e| format!("{} could not be removed: {e}", lock.display()));
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    Ok(())
}

/// Save the copy's tracked, changed and untracked files (not ignored ones) as
/// one commit on top of its HEAD, under `refs/xsi/<project>/unfinished/<run>`.
/// Nothing to save is `None`. The copy's own index is never touched. Links that
/// lead out of the copy go first ([`cut_links_out`]): what is behind them is not
/// the run's work.
pub fn save_unfinished(copy: &CopyOf, run: &str) -> Result<Option<String>, String> {
    let path = copy.path();
    cut_links_out(&path, &["HEAD", &format!("refs/heads/{BRANCH}")])?;
    let index = std::env::temp_dir().join(format!(
        "xsi-save-{}-{}.index",
        std::process::id(),
        crate::door::random_key()
    ));
    let options = Options::default().with_index(&index);
    let result = (|| {
        // Seeded from a copy of the copy's own index, whose file times let
        // `add -A` hash only what changed; `read-tree HEAD` when it has none.
        let own = git::text(&path, &["rev-parse", "--git-path", "index"]).map_err(said)?;
        let own = path.join(own);
        if own.is_file() {
            std::fs::copy(&own, &index).map_err(|e| format!("the index could not be read: {e}"))?;
        } else {
            git::git_with(&path, &["read-tree", "HEAD"], &options).map_err(said)?;
        }
        open_nested_repos(&path, &options)?;
        git::git_with(&path, &add_all_but(&[]), &options).map_err(said)?;
        // No commit of XSI's holds a canvas board, this saved one included.
        git::git_with(
            &path,
            &["reset", "-q", "HEAD", "--", board_files::ONLY],
            &options,
        )
        .map_err(said)?;
        let tree = git::text_with(&path, &["write-tree"], &options).map_err(said)?;
        let head_tree = git::text(&path, &["rev-parse", "HEAD^{tree}"]).map_err(said)?;
        if tree == head_tree {
            return Ok(None);
        }
        let commit = git::text_with(
            &path,
            &[
                "commit-tree",
                &tree,
                "-p",
                "HEAD",
                "-m",
                &format!("XSI: unfinished work of run {run}"),
            ],
            &identity(Options::default()),
        )
        .map_err(said)?;
        // Never over an earlier save: a taken name gets a number.
        let first = copy.unfinished_ref(run);
        for n in 1..=99 {
            let name = if n == 1 {
                first.clone()
            } else {
                format!("{first}-{n}")
            };
            // An empty old value: made only when no such ref exists.
            if git::git(&path, &["update-ref", &name, &commit, ""]).is_ok() {
                return Ok(Some(name));
            }
        }
        Err(format!(
            "{first} and 98 more names are taken, so the unfinished work was not saved."
        ))
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// `git add -A` for everything but the folders `left_out`. `--sparse`: a copy
/// with only part of the project on disk has its new files added too.
pub(crate) fn add_all_but(left_out: &[String]) -> Vec<String> {
    let mut args: Vec<String> = ["add", "-A", "--sparse", "--", "."]
        .into_iter()
        .map(String::from)
        .collect();
    args.extend(
        left_out
            .iter()
            .map(|name| format!(":(exclude,literal){name}")),
    );
    args
}

/// The folders in `folder` that are git repositories of their own and not in
/// the index `options` name, ignored ones left out.
pub(crate) fn nested_repos(folder: &Path, options: &Options) -> Result<Vec<String>, String> {
    let out = git::git_with(
        folder,
        &["ls-files", "-z", "-o", "--exclude-standard"],
        options,
    )
    .map_err(said)?;
    // Git lists every other new file by its name; only a repository, which it
    // does not look into, ends with a `/`.
    Ok(git::split_z(&out.stdout)
        .iter()
        .filter_map(|name| name.strip_suffix('/'))
        .map(str::to_string)
        .collect())
}

/// Turn each repository inside the copy into ordinary files, so they are saved
/// with the rest: git would keep only its commit's id. Its `.git` goes, and
/// its entry in the index `options` name. A link that leads to one goes
/// itself, never what is behind it.
fn open_nested_repos(folder: &Path, options: &Options) -> Result<(), String> {
    // One look for each level of repositories inside repositories.
    for _ in 0..50 {
        let listed = git::git_with(folder, &["ls-files", "-z", "-s"], options).map_err(said)?;
        let mut entries = Vec::new();
        for entry in git::split_z(&listed.stdout) {
            let Some((_, name)) = entry
                .split_once('\t')
                .filter(|(kind, _)| kind.starts_with("160000 "))
            else {
                continue;
            };
            // An empty folder is how git leaves one it did not fill.
            let filled = std::fs::read_dir(folder.join(name))
                .is_ok_and(|mut entries| entries.next().is_some());
            if filled {
                entries.extend_from_slice(name.as_bytes());
                entries.push(0);
            }
        }
        if !entries.is_empty() {
            git::git_with(
                folder,
                &["update-index", "--force-remove", "-z", "--stdin"],
                &options.clone().with_stdin(entries),
            )
            .map_err(said)?;
        }
        let nested = nested_repos(folder, options)?;
        if nested.is_empty() {
            return Ok(());
        }
        for name in nested {
            open_nested_repo(folder, &name).map_err(|e| {
                format!("The repository {name} in the copy could not be saved: {e}")
            })?;
            plan2code_app_lib::log::line(&format!(
                "XSI: {name} in {} was a repository of its own; its files are saved as ordinary ones",
                folder.display()
            ));
        }
    }
    Err("The copy holds too many git repositories inside each other to save its files.".into())
}

fn open_nested_repo(folder: &Path, name: &str) -> Result<(), String> {
    let mut at = folder.to_path_buf();
    for part in name.split('/').filter(|p| !p.is_empty()) {
        at.push(part);
        let meta = std::fs::symlink_metadata(&at).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return remove_any(&at).map_err(|e| e.to_string());
        }
    }
    if same_folder(&at, folder) {
        return Err("it is the copy itself".into());
    }
    remove_any(&at.join(".git")).map_err(|e| e.to_string())?;
    // Git never looked into it, so the links in it are not cut yet.
    let mut links = Vec::new();
    links_within(folder, name, &mut links)?;
    for link in links {
        std::fs::remove_dir(folder.join(&link)).map_err(|e| format!("{link}: {e}"))?;
    }
    Ok(())
}

/// `options` with XSI as the author and committer of its own side commits.
pub fn identity(options: Options) -> Options {
    options
        .with_env("GIT_AUTHOR_NAME", XSI_NAME)
        .with_env("GIT_AUTHOR_EMAIL", XSI_EMAIL)
        .with_env("GIT_COMMITTER_NAME", XSI_NAME)
        .with_env("GIT_COMMITTER_EMAIL", XSI_EMAIL)
}

/// What `clean` did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Cleaned {
    /// The ref an earlier run's unfinished work was saved under.
    pub saved: Option<String>,
    /// Picked private files copied in.
    pub copied: Vec<String>,
    /// Picked private files no longer in the person's folder.
    pub missing: Vec<String>,
}

/// Make the copy ready for `run`: save an earlier run's unfinished work to
/// the side, put the copy back on the branch with nothing uncommitted, remove
/// its `specs/` and `specs--completed/`, keep ignored folders such as
/// installed packages, then copy the picked private files in again.
pub fn clean(copy: &CopyOf, run: &str, private_files: &[String]) -> Result<Cleaned, String> {
    let path = make_copy(copy)?;
    drop_stale_lock(copy)?;
    let mut cleaned = Cleaned {
        saved: save_unfinished(copy, run)?,
        ..Cleaned::default()
    };
    // An operation an agent left halfway; each may simply not be going.
    for args in [
        ["rebase", "--quit"],
        ["cherry-pick", "--quit"],
        ["revert", "--quit"],
        ["am", "--quit"],
        ["merge", "--abort"],
    ] {
        let _ = git::git(&path, &args);
    }
    git::fill(&path, &["checkout", "-f", BRANCH]).map_err(said)?;
    git::fill(&path, &["reset", "--hard", &format!("refs/heads/{BRANCH}")]).map_err(said)?;
    // Untracked files go; ignored ones (installed packages) stay.
    git::git(&path, &["clean", "-ffdq"]).map_err(said)?;
    // Under the spec folders the ignored files go too; tracked ones stay.
    let spec_folders: Vec<&str> = ["specs", "specs--completed"]
        .into_iter()
        .filter(|name| path.join(name).exists())
        .collect();
    if !spec_folders.is_empty() {
        let mut args = vec!["clean", "-ffdxq", "--"];
        args.extend(spec_folders);
        git::git(&path, &args).map_err(said)?;
    }
    place_private_files(copy, private_files, &mut cleaned)?;
    Ok(cleaned)
}

/// Put the private files into the copy as they are in the person's folder
/// now, over the ones there.
pub(crate) fn place_private_files(
    copy: &CopyOf,
    private_files: &[String],
    cleaned: &mut Cleaned,
) -> Result<(), String> {
    let path = copy.path();
    for file in private_files {
        let Some(relative) = safe_relative(file) else {
            cleaned.missing.push(file.clone());
            continue;
        };
        let from = copy.folder.join(&relative);
        if !from.is_file() {
            cleaned.missing.push(relative);
            continue;
        }
        let to = place_for_file(&path, &relative)?;
        std::fs::copy(&from, &to).map_err(|e| format!("{relative} could not be copied in: {e}"))?;
        cleaned.copied.push(relative);
    }
    Ok(())
}

/// Where `relative` (git's spelling) is written in the copy at `top`, made
/// ready so that writing it can never reach outside the copy: a folder on the
/// way that is a link (or a junction) is refused, a missing one is made, and
/// a link or folder already at the file's own place is removed, never
/// followed. Ignored links survive `git clean`, and a copy writes through a
/// link to wherever it points, the person's own file included.
pub(crate) fn place_for_file(top: &Path, relative: &str) -> Result<PathBuf, String> {
    let parts: Vec<&str> = relative.split('/').filter(|p| !p.is_empty()).collect();
    let Some((name, folders)) = parts.split_last() else {
        return Err(format!("{relative} is not a file name."));
    };
    let mut at = top.to_path_buf();
    for part in folders {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return Err(format!(
                    "{relative} was not copied in: {} in the copy is a link or a file, not a folder.",
                    at.display()
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&at).map_err(|e| format!("{relative}: {e}"))?;
            }
            Err(e) => return Err(format!("{relative}: {e}")),
        }
    }
    at.push(name);
    if let Ok(meta) = std::fs::symlink_metadata(&at) {
        let kind = meta.file_type();
        let removed = if kind.is_symlink() {
            // A file link goes with remove_file; on Windows a folder link or
            // a junction needs remove_dir. Neither follows the link.
            std::fs::remove_file(&at).or_else(|_| std::fs::remove_dir(&at))
        } else if kind.is_dir() {
            std::fs::remove_dir_all(&at)
        } else {
            Ok(())
        };
        removed.map_err(|e| format!("{relative} could not be copied in: {e}"))?;
    }
    Ok(at)
}

/// A path inside the project in git's spelling (`/` between parts), or `None`
/// for one that leaves it: absolute, on another drive, or through `..`.
pub fn safe_relative(file: &str) -> Option<String> {
    let text = file.trim().replace('\\', "/");
    let text = text.trim_start_matches("./");
    if text.is_empty() || text.starts_with('/') || text.contains(':') {
        return None;
    }
    let parts: Vec<&str> = text
        .split('/')
        .filter(|p| !p.is_empty() && *p != ".")
        .collect();
    if parts.is_empty() || parts.contains(&"..") {
        return None;
    }
    Some(parts.join("/"))
}

/* ---------------------------------------------------------- private files */

/// A file `pick_private_files` refused, and why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refused {
    pub file: String,
    pub why: String,
}

/// Set the project's private files to those of `files` that git ignores in
/// the person's folder; every other one is refused with the reason.
pub fn pick_private_files(project: &mut ProjectSettings, files: &[String]) -> Vec<Refused> {
    let folder = project.folder.clone();
    let mut refused = Vec::new();
    let mut candidates: Vec<String> = Vec::new();
    for file in files {
        let refuse = |why: &str| Refused {
            file: file.clone(),
            why: why.to_string(),
        };
        let Some(relative) = safe_relative(file) else {
            refused.push(refuse("Pick a file inside the project's folder."));
            continue;
        };
        let full = folder.join(&relative);
        if full.is_dir() {
            refused.push(refuse("This is a folder: pick the files in it one by one."));
        } else if !full.is_file() {
            refused.push(refuse("There is no such file in the project's folder."));
        } else if !candidates.contains(&relative) {
            candidates.push(relative);
        }
    }
    let ignored = ignored_of(&folder, &candidates);
    let mut picked = Vec::new();
    for file in candidates {
        if ignored.contains(&file) {
            picked.push(file);
        } else {
            refused.push(Refused {
                file,
                why: "Git does not ignore this file, so it is part of the project or could be committed. Only files git ignores can be picked."
                    .into(),
            });
        }
    }
    project.private_files = picked;
    refused
}

/// Which of `files` git ignores in `folder`. A tracked file never counts as
/// ignored.
pub fn ignored_of(folder: &Path, files: &[String]) -> Vec<String> {
    if files.is_empty() {
        return Vec::new();
    }
    let mut input = Vec::new();
    for file in files {
        input.extend_from_slice(file.as_bytes());
        input.push(0);
    }
    match git::git_with(
        folder,
        &["check-ignore", "-z", "--stdin"],
        &Options::default().with_stdin(input),
    ) {
        Ok(out) => git::split_z(&out.stdout),
        // Exit 1: none of them is ignored.
        Err(_) => Vec::new(),
    }
}

/* ------------------------------------------------------------------ setup */

/// A command XSI suggests, and where it was read from.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Suggested {
    /// Empty when nothing is needed or nothing was found.
    pub command: String,
    pub why: String,
}

/// The setup command a project's lockfiles and manifests point to.
pub fn suggest_setup(folder: &Path) -> Suggested {
    let has = |name: &str| folder.join(name).is_file();
    let mut steps: Vec<&str> = Vec::new();
    let mut found: Vec<&str> = Vec::new();
    if has("pnpm-lock.yaml") {
        steps.push("pnpm install --frozen-lockfile");
        found.push("pnpm-lock.yaml");
    } else if has("yarn.lock") {
        steps.push(if has(".yarnrc.yml") {
            "yarn install --immutable"
        } else {
            "yarn install --frozen-lockfile"
        });
        found.push("yarn.lock");
    } else if has("package-lock.json") {
        steps.push("npm ci");
        found.push("package-lock.json");
    } else if has("package.json") {
        steps.push("npm install");
        found.push("package.json with no lockfile");
    }
    if has("uv.lock") {
        steps.push("uv sync --frozen");
        found.push("uv.lock");
    }
    if has("Cargo.toml") {
        steps.push("cargo fetch");
        found.push("Cargo.toml");
    }
    if has("go.mod") {
        steps.push("go mod download");
        found.push("go.mod");
    }
    if steps.is_empty() {
        Suggested {
            command: String::new(),
            why: "No lockfile or manifest was found, so no setup looks needed.".into(),
        }
    } else {
        Suggested {
            command: steps.join(" && "),
            why: format!("From {}.", found.join(", ")),
        }
    }
}

/// Run `command` in `folder` once: how long it took, or its last lines.
pub fn try_setup(folder: &Path, command: &str) -> Result<Duration, String> {
    let started = Instant::now();
    let run = loop_tools::quick_check(folder, command, SETUP_LIMIT);
    if run.ok {
        Ok(started.elapsed())
    } else {
        Err(last_lines(&run.output, run.code))
    }
}

/// A failed setup's last [`SETUP_LINES`] lines, or why it printed none.
fn last_lines(output: &str, code: Option<i32>) -> String {
    let lines: Vec<&str> = output.lines().collect();
    let tail = lines[lines.len().saturating_sub(SETUP_LINES)..].join("\n");
    if tail.trim().is_empty() {
        match code {
            Some(code) => format!("It ended with code {code} and printed nothing."),
            None => "It did not start, or was ended.".into(),
        }
    } else {
        tail
    }
}

/// Why a stoppable setup did not finish.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SetupStopped {
    /// `stop` was set: the command and everything it started were ended.
    Stopped,
    /// It failed or ran past [`SETUP_LIMIT`]: its last lines.
    Failed(String),
}

/// How often a stoppable setup looks at its stop flag.
const SETUP_POLL: Duration = Duration::from_millis(200);

/// [`try_setup`] that ends the command, with every process it started, once
/// `stop` is set. Started through the platform shell as the app's quick check
/// is; the app library offers no run with a stop flag, so the process code is
/// here.
pub fn try_setup_stoppable(
    folder: &Path,
    command: &str,
    stop: &AtomicBool,
) -> Result<Duration, SetupStopped> {
    let mut cmd;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd = Command::new("cmd");
        // Raw, so a quoted argument reaches cmd.exe as typed.
        cmd.arg("/C").raw_arg(command);
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    {
        // Its own process group, so a stop ends every process it started.
        use std::os::unix::process::CommandExt;
        cmd = Command::new("sh");
        cmd.args(["-c", command]);
        cmd.process_group(0);
    }
    cmd.current_dir(folder)
        .env("PATH", plan2code_app_lib::node_check::resolved_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|e| SetupStopped::Failed(format!("It did not start: {e}")))?;
    let output = Arc::new(Mutex::new(Vec::new()));
    let readers = [
        child.stdout.take().map(|p| read_into(p, &output)),
        child.stderr.take().map(|p| read_into(p, &output)),
    ];
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if stop.load(Ordering::SeqCst) => {
                git::end_tree(&mut child);
                return Err(SetupStopped::Stopped);
            }
            Ok(None) if started.elapsed() >= SETUP_LIMIT => {
                git::end_tree(&mut child);
                break None;
            }
            Ok(None) => thread::sleep(SETUP_POLL),
            Err(_) => break None,
        }
    };
    // A process the command left running can hold the pipes open: wait a
    // short grace, then take what was read.
    let grace = Instant::now() + Duration::from_secs(3);
    for reader in readers.into_iter().flatten() {
        while !reader.is_finished() && Instant::now() < grace {
            thread::sleep(Duration::from_millis(25));
        }
    }
    if status.is_some_and(|s| s.success()) {
        return Ok(started.elapsed());
    }
    let bytes = output.lock().map(|b| b.clone()).unwrap_or_default();
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if status.is_none() && started.elapsed() >= SETUP_LIMIT {
        text.push_str("\n(stopped after 30 minutes)");
    }
    Err(SetupStopped::Failed(last_lines(
        &text,
        status.and_then(|s| s.code()),
    )))
}

/// Read `pipe` into `sink` on its own thread, keeping only the tail.
fn read_into<R: Read + Send + 'static>(
    mut pipe: R,
    sink: &Arc<Mutex<Vec<u8>>>,
) -> thread::JoinHandle<()> {
    let sink = Arc::clone(sink);
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut all) = sink.lock() {
                        all.extend_from_slice(&chunk[..n]);
                        let extra = all.len().saturating_sub(64 * 1024);
                        all.drain(..extra);
                    }
                }
            }
        }
    })
}

/// The project's confirmed setup command, run in the copy before every run. A
/// failure is the reason the run ends as Could not start.
pub fn run_setup(copy: &Path, project: &ProjectSettings) -> Result<(), String> {
    let command = project.setup_command.trim();
    if project.setup_none_needed || command.is_empty() {
        return Ok(());
    }
    try_setup(copy, command)
        .map(|_| ())
        .map_err(|tail| format!("The setup command `{command}` failed:\n{tail}"))
}

/* ----------------------------------------------------------------- checks */

/// The suggested check command and single-check command (with
/// [`TEST_PLACEHOLDER`] where one check's name goes). Either may be empty.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SuggestedChecks {
    pub check: String,
    pub single: String,
    pub why: String,
}

/// One row of a test map: `| Area | Paths | Run | Shared |`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MapRow {
    pub area: String,
    pub run: String,
    pub shared: bool,
}

/// The rows of every test map table in `text`.
pub fn parse_test_map(text: &str) -> Vec<MapRow> {
    let mut rows = Vec::new();
    let mut columns: Option<(usize, usize, usize)> = None;
    for line in text.lines() {
        let line = line.trim();
        if !line.starts_with('|') {
            columns = None;
            continue;
        }
        let cells: Vec<String> = line
            .trim_matches('|')
            .split('|')
            .map(|c| c.trim().to_string())
            .collect();
        let find = |name: &str| cells.iter().position(|c| c.eq_ignore_ascii_case(name));
        if let (Some(area), Some(run), Some(shared)) = (find("Area"), find("Run"), find("Shared")) {
            columns = Some((area, run, shared));
            continue;
        }
        let Some((area, run, shared)) = columns else {
            continue;
        };
        if cells
            .iter()
            .all(|c| c.chars().all(|ch| matches!(ch, '-' | ':' | ' ')))
        {
            continue;
        }
        let cell = |i: usize| cells.get(i).cloned().unwrap_or_default();
        rows.push(MapRow {
            area: cell(area),
            run: cell(run).trim_matches('`').trim().to_string(),
            shared: cell(shared).eq_ignore_ascii_case("yes"),
        });
    }
    rows
}

/// Whether `command` runs a whole suite rather than one area's tests.
fn whole_suite(command: &str) -> bool {
    let last = command.rsplit("&&").next().unwrap_or(command).trim();
    matches!(
        last,
        "npm test"
            | "npm run test"
            | "pnpm test"
            | "yarn test"
            | "cargo test"
            | "cargo test --workspace"
            | "go test ./..."
            | "pytest"
            | "uv run pytest"
            | "make test"
    )
}

/// The check commands, from the test map in `AGENTS.md` (or the file its test
/// map section links to), then the project's manifests.
pub fn suggest_checks(folder: &Path) -> SuggestedChecks {
    let from_files = checks_from_manifests(folder);
    let agents = folder.join("AGENTS.md");
    let Ok(text) = std::fs::read_to_string(&agents) else {
        return from_files;
    };
    let section = test_map_section(&text);
    let mut map_text = section.clone();
    if parse_test_map(&section).is_empty() {
        if let Some(link) = first_link(&section) {
            if let Some(relative) = safe_relative(&link) {
                if let Ok(linked) = std::fs::read_to_string(folder.join(relative)) {
                    map_text = linked;
                }
            }
        }
    }
    let rows = parse_test_map(&map_text);
    let check = rows
        .iter()
        .filter(|row| row.shared)
        .chain(rows.iter())
        .find(|row| whole_suite(&row.run))
        .map(|row| row.run.clone());
    let single = single_from_text(&text).or_else(|| single_from_text(&map_text));
    match check {
        Some(check) => SuggestedChecks {
            check,
            single: single.unwrap_or(from_files.single),
            why: "From the test map in AGENTS.md.".into(),
        },
        None => SuggestedChecks {
            single: single.unwrap_or(from_files.single.clone()),
            ..from_files
        },
    }
}

/// The text under `AGENTS.md`'s `## Test map` heading.
fn test_map_section(text: &str) -> String {
    let mut inside_section = false;
    let mut out = Vec::new();
    for line in text.lines() {
        if let Some(heading) = line.strip_prefix("## ") {
            inside_section = heading.trim().eq_ignore_ascii_case("test map");
            continue;
        }
        if inside_section {
            out.push(line);
        }
    }
    out.join("\n")
}

/// The target of the first Markdown link in `text`.
fn first_link(text: &str) -> Option<String> {
    let at = text.find("](")?;
    let rest = &text[at + 2..];
    let end = rest.find(')')?;
    let target = rest[..end].split('#').next()?.trim();
    (!target.is_empty() && !target.contains("://")).then(|| target.to_string())
}

/// A backticked command on a line that speaks of running a single test, with
/// [`TEST_PLACEHOLDER`] where the check's name goes: in place of a last
/// `<...>` argument (`node --test <file>`), else added at the end.
fn single_from_text(text: &str) -> Option<String> {
    text.lines()
        .filter(|line| {
            let lower = line.to_lowercase();
            lower.contains("single test") || lower.contains("one test")
        })
        .find_map(|line| {
            let start = line.find('`')? + 1;
            let end = start + line[start..].find('`')?;
            let command = line[start..end].trim();
            command.contains(' ').then(|| with_placeholder(command))
        })
}

fn with_placeholder(command: &str) -> String {
    if command.contains(TEST_PLACEHOLDER) {
        return command.to_string();
    }
    match command.rsplit_once(' ') {
        Some((lead, last)) if last.starts_with('<') && last.ends_with('>') => {
            format!("{lead} {TEST_PLACEHOLDER}")
        }
        _ => format!("{command} {TEST_PLACEHOLDER}"),
    }
}

fn checks_from_manifests(folder: &Path) -> SuggestedChecks {
    let has = |name: &str| folder.join(name).is_file();
    if let Ok(text) = std::fs::read_to_string(folder.join("package.json")) {
        let test = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|json| json["scripts"]["test"].as_str().map(str::to_string))
            .filter(|test| !test.contains("no test specified"));
        if let Some(test) = test {
            let runner = if has("pnpm-lock.yaml") {
                "pnpm"
            } else if has("yarn.lock") {
                "yarn"
            } else {
                "npm"
            };
            let single = if test.contains("vitest") {
                format!("npx vitest run {TEST_PLACEHOLDER}")
            } else if test.contains("jest") {
                format!("npx jest {TEST_PLACEHOLDER}")
            } else if test.contains("node --test") {
                format!("node --test {TEST_PLACEHOLDER}")
            } else if test.contains("mocha") {
                format!("npx mocha {TEST_PLACEHOLDER}")
            } else {
                String::new()
            };
            return SuggestedChecks {
                check: format!("{runner} test"),
                single,
                why: "From the test script in package.json.".into(),
            };
        }
    }
    if has("Cargo.toml") {
        return SuggestedChecks {
            check: "cargo test".into(),
            single: format!("cargo test {TEST_PLACEHOLDER}"),
            why: "From Cargo.toml.".into(),
        };
    }
    if has("go.mod") {
        return SuggestedChecks {
            check: "go test ./...".into(),
            single: format!("go test ./... -run {TEST_PLACEHOLDER}"),
            why: "From go.mod.".into(),
        };
    }
    if let Ok(text) = std::fs::read_to_string(folder.join("pyproject.toml")) {
        if text.contains("pytest") {
            let runner = if has("uv.lock") {
                "uv run pytest"
            } else {
                "pytest"
            };
            return SuggestedChecks {
                check: runner.into(),
                single: format!("{runner} {TEST_PLACEHOLDER}"),
                why: "From pyproject.toml.".into(),
            };
        }
    }
    SuggestedChecks {
        why: "No checks were found: the project then has no checks to compare.".into(),
        ..SuggestedChecks::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::temp_dir;

    #[test]
    fn worktree_lists_read_with_their_marks() {
        let raw = b"worktree /a\0HEAD 111\0branch refs/heads/main\0\0worktree /c/x y\0HEAD 222\0branch refs/heads/XSI\0locked XSI's copy\0\0worktree /gone\0HEAD 333\0detached\0prunable gitdir file points to non-existent location\0\0";
        let trees = parse_worktrees(raw);
        assert_eq!(trees.len(), 3);
        assert_eq!(trees[0].branch.as_deref(), Some("main"));
        assert_eq!(trees[1].path, PathBuf::from("/c/x y"));
        assert!(trees[1].locked && !trees[1].prunable);
        assert!(trees[2].prunable && trees[2].branch.is_none());
    }

    #[test]
    fn links_into_the_moved_folder_follow_it() {
        let root = if cfg!(windows) { "C:/" } else { "/" };
        let at = |rest: &str| PathBuf::from(format!("{root}{rest}"));
        let (from, to) = (at("old copy"), at("new place/copy"));
        assert_eq!(
            repointed(&at("old copy/node_modules/.store/a"), &from, &to),
            to.join("node_modules").join(".store").join("a")
        );
        assert_eq!(repointed(&at("old copy"), &from, &to), to);
        // Beside the folder, outside it, or relative: as it was.
        for kept in [at("old copy 2/x"), at("elsewhere/x"), PathBuf::from("../x")] {
            assert_eq!(repointed(&kept, &from, &to), kept);
        }
    }

    #[test]
    fn only_paths_inside_the_project_are_safe() {
        assert_eq!(safe_relative("./.env").as_deref(), Some(".env"));
        assert_eq!(
            safe_relative("config\\local.json").as_deref(),
            Some("config/local.json")
        );
        for bad in ["", "/etc/passwd", "C:/x", "../x", "a/../../x", "."] {
            assert_eq!(safe_relative(bad), None, "{bad}");
        }
    }

    #[test]
    fn setup_is_read_from_lockfiles_and_manifests() {
        let dir = temp_dir("setup");
        assert_eq!(suggest_setup(&dir).command, "");
        std::fs::write(dir.join("package.json"), "{}").unwrap();
        assert_eq!(suggest_setup(&dir).command, "npm install");
        std::fs::write(dir.join("package-lock.json"), "{}").unwrap();
        assert_eq!(suggest_setup(&dir).command, "npm ci");
        std::fs::write(dir.join("Cargo.toml"), "").unwrap();
        std::fs::write(dir.join("go.mod"), "").unwrap();
        std::fs::write(dir.join("uv.lock"), "").unwrap();
        assert_eq!(
            suggest_setup(&dir).command,
            "npm ci && uv sync --frozen && cargo fetch && go mod download"
        );
        std::fs::write(dir.join("yarn.lock"), "").unwrap();
        std::fs::write(dir.join(".yarnrc.yml"), "").unwrap();
        assert!(suggest_setup(&dir)
            .command
            .starts_with("yarn install --immutable"));
        std::fs::write(dir.join("pnpm-lock.yaml"), "").unwrap();
        assert!(suggest_setup(&dir)
            .command
            .starts_with("pnpm install --frozen-lockfile"));
    }

    #[test]
    fn checks_come_from_the_test_map_first() {
        let dir = temp_dir("checks");
        assert_eq!(suggest_checks(&dir).check, "");
        std::fs::write(
            dir.join("package.json"),
            r#"{"scripts":{"test":"vitest run"}}"#,
        )
        .unwrap();
        let found = suggest_checks(&dir);
        assert_eq!(found.check, "npm test");
        assert_eq!(found.single, "npx vitest run {test}");
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(
            dir.join("AGENTS.md"),
            "# A\n\n## Test map\n\nSee [the map](./docs/map.md).\n\nRun a single test with `node scripts/one.mjs <file>`.\n\n## Other\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("docs").join("map.md"),
            "| Area | Paths | Run | Shared |\n|---|---|---|---|\n| UI | `ui/**` | `node --test ui.mjs` | no |\n| Shared code | `lib/**` | `npm test` | yes |\n",
        )
        .unwrap();
        let found = suggest_checks(&dir);
        assert_eq!(found.check, "npm test");
        assert_eq!(found.single, "node scripts/one.mjs {test}");
        assert_eq!(
            with_placeholder("cargo test -p a"),
            "cargo test -p a {test}"
        );
        assert_eq!(
            with_placeholder("npx jest {test} --ci"),
            "npx jest {test} --ci"
        );
        assert!(found.why.contains("test map"));
    }

    #[test]
    fn a_failed_setup_hands_back_its_last_lines() {
        let dir = temp_dir("setup-run");
        let command = if cfg!(windows) {
            "echo one && echo two && exit 3"
        } else {
            "echo one; echo two; exit 3"
        };
        let tail = try_setup(&dir, command).unwrap_err();
        assert!(tail.contains("two"), "{tail}");
        assert!(try_setup(&dir, "echo fine").is_ok());
        let project = ProjectSettings {
            setup_command: command.into(),
            setup_confirmed: true,
            ..ProjectSettings::default()
        };
        assert!(run_setup(&dir, &project).unwrap_err().contains("failed"));
        let none = ProjectSettings {
            setup_none_needed: true,
            ..project
        };
        assert_eq!(run_setup(&dir, &none), Ok(()));
    }

    #[test]
    fn a_stoppable_setup_ends_with_everything_it_started() {
        let dir = temp_dir("setup-stop");
        // A process of its own that would write the marker after 3 seconds,
        // then a long wait.
        let command = if cfg!(windows) {
            "start /b cmd /c \"ping -n 4 127.0.0.1 >nul & echo late> marker.txt\" & ping -n 30 127.0.0.1 >nul"
        } else {
            "(sleep 3; echo late > marker.txt) & sleep 30"
        };
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let setter = thread::spawn(move || {
            thread::sleep(Duration::from_millis(500));
            flag.store(true, Ordering::SeqCst);
            Instant::now()
        });
        let result = try_setup_stoppable(&dir, command, &stop);
        let set_at = setter.join().unwrap();
        assert_eq!(result, Err(SetupStopped::Stopped));
        assert!(set_at.elapsed() < Duration::from_secs(2), "stopped late");
        thread::sleep(Duration::from_secs(4));
        assert!(
            !dir.join("marker.txt").exists(),
            "a process it started kept running"
        );
    }

    #[test]
    fn a_stoppable_setup_reports_its_time_or_its_last_lines() {
        let dir = temp_dir("setup-stoppable");
        let stop = AtomicBool::new(false);
        assert!(try_setup_stoppable(&dir, "echo fine", &stop).is_ok());
        let command = if cfg!(windows) {
            "echo one && echo two && exit 3"
        } else {
            "echo one; echo two; exit 3"
        };
        match try_setup_stoppable(&dir, command, &stop) {
            Err(SetupStopped::Failed(tail)) => assert!(tail.contains("two"), "{tail}"),
            other => panic!("{other:?}"),
        }
    }
}
