//! What a board file is, for everything that must leave boards out of a
//! commit: the Implementation Loop, the Review Loop and XSI. A board kept with
//! the project lives in `.plan2code/boards/`, where it is the person's to
//! commit. A path is judged here by `is_board_path`, and git is told the same
//! rule through `EXCLUDE` and `ONLY`. The console's twin is `isBoardPath` in
//! `git-repo.mjs`; both answer the cases in
//! `scripts/fixtures/board-path-cases.json`.

use std::collections::BTreeSet;
use std::path::Path;

use crate::loop_tools::{self, GitPath};

/// The pathspec for everything but boards. git needs one that takes something
/// beside it, such as `:(top)`.
pub const EXCLUDE: &str = ":(top,exclude,glob)**/.plan2code/boards/**";
/// The pathspec for boards and nothing else.
pub const ONLY: &str = ":(top,glob)**/.plan2code/boards/**";

/// Where a board's own part of `path` starts: just after the first
/// `.plan2code/boards/` made of whole path parts.
fn boards_end(path: &str) -> Option<usize> {
    const FOLDER: &str = ".plan2code/boards/";
    path.match_indices(FOLDER)
        .find(|(at, _)| *at == 0 || path.as_bytes()[at - 1] == b'/')
        .map(|(at, _)| at + FOLDER.len())
        .filter(|end| *end < path.len())
}

/// Whether `path`, as git prints it, is below a `.plan2code/boards/` folder at
/// any depth. Whole path parts are compared, with exact case.
pub fn is_board_path(path: &str) -> bool {
    boards_end(path).is_some()
}

/// The board id in a board file's text.
fn board_id(text: &[u8]) -> Option<String> {
    let board: serde_json::Value = serde_json::from_slice(text).ok()?;
    board["plan2code"]["id"].as_str().map(str::to_string)
}

/// The id a pictures folder is named after.
fn pictures_id(name: &str) -> Option<&str> {
    name.strip_suffix(".pictures")
        .filter(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// How many boards have uncommitted changes, 0 when git cannot say. A board's
/// pictures count with it, a renamed board counts once, and a pictures folder
/// changed on its own counts as one more. `countBoards` in `git-repo.mjs`
/// counts the same way.
pub fn boards_changed(project: &Path) -> usize {
    let Ok(changed) = loop_tools::git_changed_boards(project) else {
        return 0;
    };
    if changed.is_empty() {
        return 0;
    }
    let Some(top) = loop_tools::git_toplevel(project) else {
        return 0;
    };
    // The boards folder and id of every board counted so far.
    let mut seen: BTreeSet<(String, String)> = BTreeSet::new();
    let mut names: BTreeSet<&str> = BTreeSet::new();
    let mut gone: Vec<(&str, GitPath)> = Vec::new();
    let mut pictures: Vec<(&str, &str)> = Vec::new();
    let mut count = 0;
    for path in &changed {
        // git lists a file taken out of the index and still on disk twice.
        if !names.insert(&path.shown) {
            continue;
        }
        let Some(end) = boards_end(&path.shown) else {
            continue;
        };
        let (folder, rest) = path.shown.split_at(end);
        match rest.split_once('/') {
            Some((first, _)) => pictures.extend(pictures_id(first).map(|id| (folder, id))),
            None if rest.ends_with(".canvas") => {
                let file = path.under(&top);
                match std::fs::symlink_metadata(&file) {
                    Err(_) => gone.push((folder, path.clone())),
                    Ok(meta) => {
                        count += 1;
                        let text = meta.is_file().then(|| std::fs::read(&file).ok()).flatten();
                        if let Some(id) = text.as_deref().and_then(board_id) {
                            seen.insert((folder.to_string(), id));
                        }
                    }
                }
            }
            None => {}
        }
    }
    // A board file that is gone says its id only in the last commit.
    let paths: Vec<GitPath> = gone.iter().map(|(_, path)| path.clone()).collect();
    let texts = loop_tools::git_head_files(project, &paths);
    for ((folder, _), text) in gone.iter().zip(texts) {
        let id = text.as_deref().and_then(board_id);
        if id.is_none_or(|id| seen.insert((folder.to_string(), id))) {
            count += 1;
        }
    }
    for (folder, id) in pictures {
        if seen.insert((folder.to_string(), id.to_string())) {
            count += 1;
        }
    }
    count
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::loop_driver::tests::{git_in, git_ready};
    use std::path::PathBuf;

    /// A board file's text, as the console writes one.
    pub(crate) fn board_text(id: &str, words: &str) -> String {
        format!(
            "{{\n\"plan2code\":{{\"format\":1,\"id\":\"{id}\",\"title\":\"{words}\"}},\n\"nodes\":[],\n\"edges\":[]\n}}\n"
        )
    }

    pub(crate) fn write(repo: &Path, path: &str, text: &str) {
        let file = repo.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    pub(crate) fn commit_everything(repo: &Path, subject: &str) {
        git_in(repo, &["add", "-A"]);
        git_in(repo, &["commit", "-q", "-m", subject]);
    }

    /// Leave a merge open in `repo`: one board is in conflict, another came in
    /// cleanly and is staged, and `both`, when named, is a file in conflict.
    pub(crate) fn open_merge(repo: &Path, both: Option<&str>) {
        const BOARD: &str = ".plan2code/boards/shared.canvas";
        let main = git_in(repo, &["rev-parse", "--abbrev-ref", "HEAD"]);
        let main = main.trim();
        write(repo, BOARD, "base\n");
        commit_everything(repo, "a shared board");
        git_in(repo, &["checkout", "-q", "-b", "teammate"]);
        write(repo, BOARD, "theirs\n");
        write(repo, ".plan2code/boards/incoming.canvas", "theirs\n");
        if let Some(file) = both {
            write(repo, file, "theirs\n");
        }
        commit_everything(repo, "the teammate's boards");
        git_in(repo, &["checkout", "-q", main]);
        write(repo, BOARD, "ours\n");
        if let Some(file) = both {
            write(repo, file, "ours\n");
        }
        commit_everything(repo, "our boards");
        let merged = std::process::Command::new("git")
            .args(["merge", "-q", "teammate"])
            .current_dir(repo)
            .output()
            .expect("run git");
        assert!(!merged.status.success(), "the board is in conflict");
        assert!(repo.join(".git/MERGE_HEAD").exists());
    }

    /// An empty repository in a unique temp folder, scrubbed of global config.
    pub(crate) fn empty_repo(name: &str) -> PathBuf {
        let repo =
            std::env::temp_dir().join(format!("plan2code-boards-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&repo);
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q"]);
        for (key, value) in [
            ("user.name", "Board Test"),
            ("user.email", "board@example.com"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
            ("core.hooksPath", ".git/hooks"),
        ] {
            git_in(&repo, &["config", key, value]);
        }
        repo
    }

    fn cases() -> Vec<(String, bool)> {
        let file: serde_json::Value = serde_json::from_str(include_str!(
            "../../../scripts/fixtures/board-path-cases.json"
        ))
        .unwrap();
        let cases = file["cases"].as_array().unwrap();
        assert!(cases.len() > 10);
        cases
            .iter()
            .map(|case| {
                let path = case["path"].as_str().unwrap().to_string();
                (path, case["board"].as_bool().unwrap())
            })
            .collect()
    }

    /// The same file drives `scripts/test-git-repo.mjs`, so the app and the
    /// console keep one rule.
    #[test]
    fn the_shared_board_path_cases_all_answer_the_same() {
        for (path, board) in cases() {
            assert_eq!(is_board_path(&path), board, "{path}");
        }
        assert!(!is_board_path(""));
        assert!(!is_board_path(".plan2code/boards/"));
    }

    #[test]
    fn git_reads_both_pathspecs_as_the_rule_does() {
        if !git_ready("board pathspecs") {
            return;
        }
        let repo = empty_repo("pathspecs");
        let (mut boards, mut others) = (Vec::new(), Vec::new());
        for (path, board) in cases() {
            write(&repo, &path, "x\n");
            let list = if board { &mut boards } else { &mut others };
            list.push(path);
        }
        boards.sort();
        others.sort();
        git_in(&repo, &["add", "-A"]);
        // Asked from a folder inside it too: the pathspecs start at the top.
        for from in [repo.clone(), repo.join("apps/web")] {
            let list = |spec: &[&str]| {
                let mut args = vec!["diff", "--cached", "--name-only", "-z", "--"];
                args.extend(spec);
                let mut names: Vec<String> = git_in(&from, &args)
                    .split('\0')
                    .filter(|name| !name.is_empty())
                    .map(str::to_string)
                    .collect();
                names.sort();
                names
            };
            assert_eq!(list(&[ONLY]), boards);
            assert_eq!(list(&[":(top)", EXCLUDE]), others);
        }
        let mut changed = loop_tools::git_status_porcelain(&repo).unwrap();
        changed.sort();
        assert_eq!(changed, others, "the loops' own list");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn changed_boards_are_counted_with_their_pictures_and_a_rename_once() {
        if !git_ready("board count") {
            return;
        }
        let repo = empty_repo("count");
        let id = |n: u32| format!("{n:016x}");
        let at = |name: &str| format!("web/.plan2code/boards/{name}");
        let picture = |n: u32| at(&format!("{}.pictures/{}.jpg", id(n), id(99)));
        assert_eq!(boards_changed(&repo), 0);
        for n in 1..=5 {
            write(
                &repo,
                &at(&format!("b{n} é.canvas")),
                &board_text(&id(n), "was"),
            );
            write(&repo, &picture(n), "jpg");
        }
        write(&repo, "a.txt", "a");
        // Before a first commit, and untracked: a board and its picture are one.
        assert_eq!(boards_changed(&repo), 5);
        commit_everything(&repo, "First");
        assert_eq!(boards_changed(&repo), 0);
        write(&repo, "a.txt", "b");
        write(&repo, &at("notes.txt"), "not a board");
        assert_eq!(boards_changed(&repo), 0, "only boards count");

        // 1: changed with its picture. 2: deleted with its picture. 3: renamed,
        // which leaves an old name behind. 4: its picture only. 5: untouched.
        write(&repo, &at("b1 é.canvas"), &board_text(&id(1), "now"));
        write(&repo, &picture(1), "jpg 2");
        assert_eq!(boards_changed(&repo), 1);
        std::fs::remove_file(repo.join(at("b2 é.canvas"))).unwrap();
        std::fs::remove_file(repo.join(picture(2))).unwrap();
        assert_eq!(boards_changed(&repo), 2);
        std::fs::rename(repo.join(at("b3 é.canvas")), repo.join(at("new.canvas"))).unwrap();
        assert_eq!(boards_changed(&repo), 3);
        write(&repo, &picture(4), "jpg 2");
        assert_eq!(boards_changed(&repo), 4);
        assert_eq!(boards_changed(&repo.join("web")), 4, "from a subfolder");
        // Out of the index and still on disk: git lists it twice.
        git_in(&repo, &["rm", "-q", "--cached", &at("b5 é.canvas")]);
        assert_eq!(boards_changed(&repo), 5);
        // A board whose text does not parse still counts.
        write(&repo, &at("b5 é.canvas"), "<<<<<<< HEAD");
        assert_eq!(boards_changed(&repo), 5);
        let _ = std::fs::remove_dir_all(&repo);
        assert_eq!(boards_changed(&repo), 0, "git cannot say");
    }
}
