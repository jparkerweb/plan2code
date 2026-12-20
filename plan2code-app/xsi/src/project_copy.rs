//! XSI's lasting copy of a project: a git worktree at
//! `<copies folder>/<project>` holding the `XSI` branch. Made, rebuilt, moved
//! and cleaned here, with the hand-picked ignored files copied in and the
//! setup command run before each run. Nothing here uses the stash (it is
//! shared with the person's folder) or writes into the person's folder beyond
//! git's own records of the worktree, the branch and `refs/xsi/`.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use plan2code_app_lib::loop_tools;

use crate::git::{self, GitError, Options};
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

/// Every worktree of the repository at `folder`, the main one first.
pub fn worktrees(folder: &Path) -> Vec<Worktree> {
    git::git(folder, &["worktree", "list", "--porcelain", "-z"])
        .map(|out| parse_worktrees(&out.stdout))
        .unwrap_or_default()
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
    let mut trees = worktrees(&copy.folder);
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
        trees = worktrees(&copy.folder);
    }
    let ours = trees
        .iter()
        .find(|tree| same_folder(&tree.path, &path))
        .cloned();
    // The project folder moved: the copy no longer finds its repository.
    if ours.is_some() && git::text(&path, &["rev-parse", "--git-dir"]).is_err() {
        let _ = git::git(
            &copy.folder,
            &["worktree".as_ref(), "repair".as_ref(), path.as_os_str()],
        );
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
            git::git(&copy.folder, &args).map_err(said)?;
        }
    }
    mark_branch(&copy.folder);
    Ok(path)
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
    let registered = worktrees(&copy.folder)
        .into_iter()
        .any(|tree| same_folder(&tree.path, &path));
    if registered && path.exists() {
        rebuilt.saved = save_unfinished(copy, label)?;
    }
    if registered {
        unlock(&copy.folder, &path);
        if git::git(
            &copy.folder,
            &[
                "worktree".as_ref(),
                "remove".as_ref(),
                "--force".as_ref(),
                "--force".as_ref(),
                path.as_os_str(),
            ],
        )
        .is_err()
        {
            remove_copy_folder(copy)?;
            forget_worktree(&copy.folder, &path)?;
        }
    } else if path.join(".git").is_file() {
        // Only a copy of this project that git forgot is deleted; any other
        // folder there (another repository's worktree) is the person's.
        if !worktree_of(&copy.folder, &path) {
            return Err(format!(
                "{} is in the way and is not XSI's copy. Move it somewhere else, then try again.",
                path.display()
            ));
        }
        remove_copy_folder(copy)?;
    }
    Ok(rebuilt)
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
    match std::fs::remove_dir_all(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{} could not be deleted: {e}", path.display())),
    }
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

/// Save the copy's tracked, changed and untracked files (not ignored ones) as
/// one commit on top of its HEAD, under `refs/xsi/<project>/unfinished/<run>`.
/// Nothing to save is `None`. The copy's own index is never touched.
pub fn save_unfinished(copy: &CopyOf, run: &str) -> Result<Option<String>, String> {
    let path = copy.path();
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
        git::git_with(&path, &["add", "-A", "--", "."], &options).map_err(said)?;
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
    git::git(&path, &["checkout", "-f", BRANCH]).map_err(said)?;
    git::git(&path, &["reset", "--hard", &format!("refs/heads/{BRANCH}")]).map_err(said)?;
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
    Ok(cleaned)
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
        let lines: Vec<&str> = run.output.lines().collect();
        let tail = lines[lines.len().saturating_sub(SETUP_LINES)..].join("\n");
        Err(if tail.trim().is_empty() {
            match run.code {
                Some(code) => format!("It ended with code {code} and printed nothing."),
                None => "It did not start, or was ended.".into(),
            }
        } else {
            tail
        })
    }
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
}
