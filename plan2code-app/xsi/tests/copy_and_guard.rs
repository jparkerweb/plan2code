//! The project copy and the guard, on throwaway git folders (Phase 5).

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::path::Path;

use git_fixture::{commit_all, folder, git, server, try_git, write, Repo};
use plan2code_xsi_lib::guard::{self, Changed, Rule};
use plan2code_xsi_lib::outside::{self, GotOut, OutsideChange};
use plan2code_xsi_lib::project_check::check_project;
use plan2code_xsi_lib::project_copy::{
    self, clean, make_copy, move_copies, pick_private_files, rebuild_copy, worktrees, CopyOf,
};
use plan2code_xsi_lib::run::record::RunRecord;
use plan2code_xsi_lib::run::steps::commit_changes;
use plan2code_xsi_lib::safe_env::safe_env;
use plan2code_xsi_lib::settings::{AppSettings, ProjectSettings};

fn copy_of(repo: &Repo, tag: &str) -> CopyOf {
    CopyOf {
        name: "the project".into(),
        folder: repo.dir.clone(),
        main_branch: "main".into(),
        copies: folder(&format!("{tag} copies")),
    }
}

fn settings(repo: &Repo) -> ProjectSettings {
    ProjectSettings {
        folder: repo.dir.clone(),
        ..ProjectSettings::default()
    }
}

/// Everything about the person's folder that must never change: branch,
/// HEAD, files, branches and tags, the stash and git's settings file.
fn untouched_state(repo: &Repo) -> (outside::Snapshot, String, Vec<u8>) {
    (
        outside::note(&repo.dir).unwrap(),
        String::from_utf8_lossy(&try_git(&repo.dir, &["stash", "list"]).stdout).into_owned(),
        std::fs::read(repo.dir.join(".git").join("config")).unwrap(),
    )
}

fn rules_broken(copy: &Path, project: &ProjectSettings) -> Vec<(String, Rule)> {
    let changed = guard::changed_files(copy).unwrap();
    guard::rules(copy, project, &changed)
        .into_iter()
        .map(|b| (b.file, b.rule))
        .collect()
}

#[test]
fn making_cleaning_rebuilding_and_moving_leave_the_persons_folder_alone() {
    let repo = Repo::new("untouched");
    repo.write(".gitignore", "node_modules/\n.env\n");
    repo.commit("Ignore packages");
    repo.write(".env", "TOKEN=mine\n");
    repo.write("notes.md", "my own unfinished work\n");
    let before = untouched_state(&repo);
    let home = folder("untouched home");
    let mut app = AppSettings::default();
    let copy = copy_of(&repo, "untouched");

    let path = make_copy(&copy).unwrap();
    assert_eq!(path, copy.path());
    assert_eq!(git(&path, &["symbolic-ref", "--short", "HEAD"]), "XSI");
    let ours = worktrees(&repo.dir)
        .into_iter()
        .find(|t| t.branch.as_deref() == Some("XSI"))
        .unwrap();
    assert!(ours.locked, "git must never prune the copy");
    // A second make finds it ready.
    assert_eq!(make_copy(&copy).unwrap(), path);
    clean(&copy, "1", &[]).unwrap();
    rebuild_copy(&copy).unwrap();
    let moved_to = folder("untouched moved copies");
    let left_behind = move_copies(
        &home,
        &mut app,
        std::slice::from_ref(&copy),
        &moved_to,
        false,
    )
    .unwrap();
    assert!(left_behind.is_empty(), "{left_behind:?}");
    assert_eq!(app.copies_folder.as_deref(), Some(moved_to.as_path()));
    assert!(moved_to.join("the project").join("README.md").is_file());
    assert!(!copy.path().exists());

    assert_eq!(untouched_state(&repo), before);
    assert_eq!(
        std::fs::read_to_string(repo.dir.join("notes.md")).unwrap(),
        "my own unfinished work\n"
    );
}

#[test]
fn moving_is_refused_while_a_run_is_going_and_a_failure_leaves_every_copy() {
    let repo = Repo::new("move refused");
    let copy = copy_of(&repo, "move refused");
    make_copy(&copy).unwrap();
    let home = folder("move refused home");
    let mut app = AppSettings::default();
    let target = folder("move refused target");
    let refused =
        move_copies(&home, &mut app, std::slice::from_ref(&copy), &target, true).unwrap_err();
    assert!(refused.contains("while a run is going"), "{refused}");
    // Something already in the way: nothing moves and the setting stays.
    std::fs::create_dir_all(target.join("the project")).unwrap();
    let failed =
        move_copies(&home, &mut app, std::slice::from_ref(&copy), &target, false).unwrap_err();
    assert!(failed.contains("left where it was"), "{failed}");
    assert!(copy.path().join("README.md").is_file());
    assert_eq!(app.copies_folder, None);
}

#[test]
fn a_failed_save_of_the_new_place_moves_every_copy_back() {
    let repo = Repo::new("move save");
    let copy = copy_of(&repo, "move save");
    make_copy(&copy).unwrap();
    // A home that is a file: the setting cannot be written under it.
    let home = folder("move save home").join("not a folder");
    std::fs::write(&home, "x").unwrap();
    let mut app = AppSettings::default();
    let target = folder("move save target");
    let failed =
        move_copies(&home, &mut app, std::slice::from_ref(&copy), &target, false).unwrap_err();
    assert!(failed.contains("left where it was"), "{failed}");
    assert!(copy.path().join("README.md").is_file());
    assert!(!target.join("the project").exists());
    assert_eq!(app.copies_folder, None);
    assert!(worktrees(&repo.dir)
        .iter()
        .any(|tree| project_check_same(&tree.path, &copy.path())));
    // The copy still works where it was.
    assert_eq!(make_copy(&copy).unwrap(), copy.path());
}

fn project_check_same(a: &Path, b: &Path) -> bool {
    plan2code_xsi_lib::project_check::same_folder(a, b)
}

#[test]
fn a_private_file_is_copied_in_without_following_a_link() {
    let repo = Repo::new("private links");
    // `conf`, not `conf/`: git takes a unix link for a file, so a pattern for
    // folders only would leave it untracked and `git clean` would delete it.
    repo.write(".gitignore", ".env.local\nconf\n");
    repo.write(".env.local", "MINE=1\n");
    repo.write("conf/.env.local", "MINE=2\n");
    repo.commit("Ignore the private files");
    let copy = copy_of(&repo, "private links");
    let path = make_copy(&copy).unwrap();
    let outside = folder("private links outside");
    write(&outside, "target.txt", "keep me\n");

    // A folder on the way that is a link: refused, and nothing written there.
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(&outside, path.join("conf"));
    #[cfg(windows)]
    let made = std::process::Command::new("cmd")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(path.join("conf"))
        .arg(&outside)
        .output()
        .map(|out| assert!(out.status.success(), "{out:?}"));
    made.unwrap();
    let refused = clean(&copy, "linked-folder", &["conf/.env.local".into()]).unwrap_err();
    assert!(refused.contains("not a folder"), "{refused}");
    assert!(!outside.join(".env.local").exists());

    // A link at the file's own place, to a file outside and to the person's
    // own file: removed, never written through.
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(outside.join("target.txt"), path.join(".env.local"));
    #[cfg(windows)]
    let linked =
        std::os::windows::fs::symlink_file(outside.join("target.txt"), path.join(".env.local"));
    if linked.is_err() {
        // Windows makes file links only in developer mode or as an administrator.
        eprintln!("skipped: this system does not let a test make file links");
        return;
    }
    let cleaned = clean(&copy, "linked-file", &[".env.local".into()]).unwrap();
    assert_eq!(cleaned.copied, vec![".env.local".to_string()]);
    assert_eq!(
        std::fs::read_to_string(outside.join("target.txt")).unwrap(),
        "keep me\n"
    );
    let meta = std::fs::symlink_metadata(path.join(".env.local")).unwrap();
    assert!(meta.file_type().is_file());
    assert_eq!(
        std::fs::read_to_string(path.join(".env.local")).unwrap(),
        "MINE=1\n"
    );

    std::fs::remove_file(path.join(".env.local")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(repo.dir.join(".env.local"), path.join(".env.local")).unwrap();
    #[cfg(windows)]
    std::os::windows::fs::symlink_file(repo.dir.join(".env.local"), path.join(".env.local"))
        .unwrap();
    clean(&copy, "linked-back", &[".env.local".into()]).unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.dir.join(".env.local")).unwrap(),
        "MINE=1\n"
    );
    assert!(std::fs::symlink_metadata(path.join(".env.local"))
        .unwrap()
        .file_type()
        .is_file());
}

#[test]
fn rebuilding_leaves_another_repositorys_worktree_alone() {
    let repo = Repo::new("rebuild other");
    let copy = copy_of(&repo, "rebuild other");
    let other = Repo::new("rebuild other repo");
    let place = copy.path();
    let place_text = place.to_string_lossy().into_owned();
    other.git(&["worktree", "add", "-q", "-b", "theirs", &place_text]);
    let refused = project_copy::rebuild_copy(&copy).unwrap_err();
    assert!(refused.contains("is in the way"), "{refused}");
    assert!(place.join("README.md").is_file());
    assert!(worktrees(&other.dir)
        .iter()
        .any(|tree| project_check_same(&tree.path, &place)));
}

#[test]
fn a_copy_git_no_longer_lists_is_never_deleted_with_files_in_it() {
    let repo = Repo::new("forgotten");
    let copy = copy_of(&repo, "forgotten");
    let path = make_copy(&copy).unwrap();
    write(&path, "unfinished.txt", "work\n");

    // Git fails: that is not "there are no copies".
    let config = repo.dir.join(".git/config");
    let good = std::fs::read(&config).unwrap();
    std::fs::write(&config, "[broken").unwrap();
    project_copy::remove_copy(&copy).unwrap_err();
    std::fs::write(&config, good).unwrap();
    assert!(path.join("unfinished.txt").is_file());

    // The project was cloned again in its place: no record of the copy.
    std::fs::remove_dir_all(repo.dir.join(".git/worktrees")).unwrap();
    for refused in [
        project_copy::rebuild_copy(&copy).unwrap_err(),
        project_copy::remove_copy(&copy).unwrap_err(),
    ] {
        assert!(refused.contains("cannot be saved"), "{refused}");
    }
    assert!(path.join("unfinished.txt").is_file());
    // Emptied by the person, all but its `.git`: made again.
    for entry in std::fs::read_dir(&path).unwrap().flatten() {
        if entry.file_name() != ".git" {
            let at = entry.path();
            if at.is_dir() {
                std::fs::remove_dir_all(at).unwrap();
            } else {
                std::fs::remove_file(at).unwrap();
            }
        }
    }
    project_copy::rebuild_copy(&copy).unwrap();
    assert!(path.join("README.md").is_file());
}

#[test]
fn a_git_that_fails_is_no_answer_about_history() {
    let repo = Repo::new("ancestor");
    let first = repo.git(&["rev-parse", "HEAD"]);
    repo.write("more.txt", "more\n");
    repo.commit("More");
    let is = |a: &str, b: &str| plan2code_xsi_lib::git::is_ancestor(&repo.dir, a, b);
    assert!(is(&first, "HEAD").unwrap());
    assert!(!is("HEAD", &first).unwrap());
    is(&"1".repeat(40), "HEAD").unwrap_err();
}

#[test]
fn cleaning_keeps_packages_and_saves_unfinished_work_to_read_back() {
    let repo = Repo::new("clean");
    repo.write(".gitignore", "node_modules/\n.env.local\nspecs/\n");
    repo.write("src/app.js", "one\n");
    repo.commit("App");
    repo.write(".env.local", "KEY=picked\n");
    let mut project = settings(&repo);
    assert!(pick_private_files(&mut project, &[".env.local".into()]).is_empty());
    let copy = copy_of(&repo, "clean");
    let path = make_copy(&copy).unwrap();
    // An earlier run left this behind.
    write(
        &path,
        "node_modules/left-pad/index.js",
        "module.exports = 1;\n",
    );
    write(&path, "src/app.js", "half done\n");
    write(&path, "src/new.js", "new file\n");
    write(&path, "specs/idea/overview.md", "# Idea\n");
    git(&path, &["checkout", "-q", "-b", "elsewhere"]);

    let cleaned = clean(&copy, "7", &project.private_files).unwrap();

    let saved = cleaned.saved.expect("unfinished work was saved");
    assert_eq!(saved, "refs/xsi/the-project/unfinished/7");
    assert_eq!(
        git(&repo.dir, &["show", &format!("{saved}:src/app.js")]),
        "half done"
    );
    assert_eq!(
        git(&repo.dir, &["show", &format!("{saved}:src/new.js")]),
        "new file"
    );
    // Ignored files are not saved.
    assert!(!try_git(
        &repo.dir,
        &[
            "cat-file",
            "-e",
            &format!("{saved}:node_modules/left-pad/index.js")
        ]
    )
    .status
    .success());
    assert_eq!(git(&path, &["symbolic-ref", "--short", "HEAD"]), "XSI");
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
    assert_eq!(
        std::fs::read_to_string(path.join("src/app.js")).unwrap(),
        "one\n"
    );
    assert!(!path.join("src/new.js").exists());
    assert!(!path.join("specs").exists());
    assert!(
        path.join("node_modules/left-pad/index.js").is_file(),
        "installed packages stay"
    );
    assert_eq!(cleaned.copied, vec![".env.local".to_string()]);
    assert_eq!(
        std::fs::read_to_string(path.join(".env.local")).unwrap(),
        "KEY=picked\n"
    );
    // Nothing went through the stash.
    assert_eq!(git(&repo.dir, &["stash", "list"]), "");
    // Clean again: nothing left to save.
    assert_eq!(
        clean(&copy, "8", &project.private_files).unwrap().saved,
        None
    );
}

#[test]
fn only_files_git_ignores_can_be_picked() {
    let repo = Repo::new("pick");
    repo.write(".gitignore", ".env\n");
    repo.commit("Ignore");
    repo.write(".env", "A=1\n");
    repo.write("untracked.txt", "x\n");
    std::fs::create_dir_all(repo.dir.join("ignored-dir")).unwrap();
    let mut project = settings(&repo);
    let refused = pick_private_files(
        &mut project,
        &[
            ".env".into(),
            "README.md".into(),
            "untracked.txt".into(),
            "../outside".into(),
            "nope".into(),
            "ignored-dir".into(),
        ],
    );
    assert_eq!(project.private_files, vec![".env".to_string()]);
    let refused: Vec<&str> = refused.iter().map(|r| r.file.as_str()).collect();
    assert_eq!(
        refused,
        vec![
            "../outside",
            "nope",
            "ignored-dir",
            "README.md",
            "untracked.txt"
        ]
    );
}

#[test]
fn a_copy_whose_folder_was_deleted_or_moved_is_made_again() {
    let repo = Repo::new("gone");
    let copy = copy_of(&repo, "gone");
    let path = make_copy(&copy).unwrap();
    git(&path, &["commit", "-q", "--allow-empty", "-m", "Run 1"]);
    let run_commit = git(&path, &["rev-parse", "HEAD"]);
    // Deleted by hand: git still lists it, locked.
    std::fs::remove_dir_all(&path).unwrap();
    assert!(worktrees(&repo.dir)
        .iter()
        .any(|t| t.path.ends_with("the project")));
    let again = make_copy(&copy).unwrap();
    assert_eq!(
        git(&again, &["rev-parse", "HEAD"]),
        run_commit,
        "commits on the branch stay"
    );

    // The copies folder moved by hand, and the setting with it.
    let moved = CopyOf {
        copies: folder("gone moved copies"),
        ..copy.clone()
    };
    std::fs::remove_dir_all(&moved.copies).unwrap();
    std::fs::rename(&copy.copies, &moved.copies).unwrap();
    let repaired = make_copy(&moved).unwrap();
    assert_eq!(git(&repaired, &["rev-parse", "HEAD"]), run_commit);
    let listed = worktrees(&repo.dir);
    assert_eq!(listed.len(), 2, "{listed:?}");
    assert!(listed.iter().all(|t| t.path.exists()), "{listed:?}");

    // The project folder moved: the copy is repaired in place.
    let new_home = folder("gone project moved");
    std::fs::remove_dir_all(&new_home).unwrap();
    std::fs::rename(&repo.dir, &new_home).unwrap();
    let moved_project = CopyOf {
        folder: new_home.clone(),
        ..moved.clone()
    };
    let fixed = make_copy(&moved_project).unwrap();
    assert_eq!(git(&fixed, &["rev-parse", "HEAD"]), run_commit);
}

#[test]
fn adding_a_project_refuses_submodules_and_a_branch_xsi_did_not_make() {
    let repo = Repo::new("check");
    let copies = folder("check copies");
    assert_eq!(
        check_project(&repo.dir, "main", &copies),
        Vec::<String>::new()
    );
    let wrong = check_project(&repo.dir, "trunk", &copies);
    assert!(wrong.iter().any(|p| p.contains("\"trunk\"")), "{wrong:?}");
    let inner = check_project(&repo.dir.join(".git"), "main", &copies);
    assert_eq!(inner.len(), 1, "{inner:?}");

    // XSI's own branch, held by its copy, is fine.
    let copy = CopyOf {
        name: "the project".into(),
        folder: repo.dir.clone(),
        main_branch: "main".into(),
        copies: copies.clone(),
    };
    make_copy(&copy).unwrap();
    assert_eq!(
        check_project(&repo.dir, "main", &copies),
        Vec::<String>::new()
    );

    let other = Repo::new("check other");
    git(
        &other.dir,
        &[
            "branch",
            if cfg!(any(windows, target_os = "macos")) {
                "XSI"
            } else {
                "xsi"
            },
        ],
    );
    let foreign = check_project(&other.dir, "main", &copies);
    assert!(
        foreign.iter().any(|p| p.contains("XSI did not make it")),
        "{foreign:?}"
    );

    let with_modules = Repo::new("check modules");
    with_modules.write(
        ".gitmodules",
        "[submodule \"lib\"]\n\tpath = lib\n\turl = https://example.com/lib.git\n",
    );
    with_modules.commit("A submodule");
    let refused = check_project(&with_modules.dir, "main", &copies);
    assert!(
        refused.iter().any(|p| p.contains("submodules")),
        "{refused:?}"
    );

    let empty = folder("check empty project");
    git(&empty, &["init", "-q"]);
    let none = check_project(&empty, "main", &copies);
    assert!(none.iter().any(|p| p.contains("no commits")), "{none:?}");
    let not_git = folder("check plain folder");
    assert!(check_project(&not_git, "main", &copies)
        .iter()
        .any(|p| p.contains("not a git repository")));
}

#[test]
fn each_rule_catches_its_file_and_lets_the_near_miss_through() {
    let repo = Repo::new("rules");
    repo.write(".gitignore", ".env.local\n");
    repo.write("secrets/key.txt", "not a key, just off-limits\n");
    repo.commit("Base");
    repo.write(".env.local", "A=1\n");
    let mut project = settings(&repo);
    pick_private_files(&mut project, &[".env.local".into()]);
    project.off_limits_files = vec!["secrets/".into(), "db/schema.sql".into()];
    let copy = copy_of(&repo, "rules");
    let path = make_copy(&copy).unwrap();
    let body = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    let token = ["gh", "p_", body].concat();

    // Near misses only: nothing breaks. The picked file is in the copy and
    // still ignored, beside a template named like it.
    let cleaned = clean(&copy, "near-miss", &project.private_files).unwrap();
    assert_eq!(cleaned.copied, vec![".env.local".to_string()]);
    write(&path, ".env.local.example", "A=\n");
    write(&path, "secrets-old/a.txt", "fine\n");
    write(&path, "db/schema.sql.bak", "fine\n");
    write(&path, "id_rsa.pub", "ssh-ed25519 AAAA\n");
    write(
        &path,
        "docs/token.md",
        &["The prefix is gh", "p_ and then 36 characters."].concat(),
    );
    std::fs::write(path.join("exactly-5mb.bin"), vec![b'a'; 5 * 1024 * 1024]).unwrap();
    assert_eq!(rules_broken(&path, &project), vec![]);

    // One file for each rule.
    write(&path, "secrets/new.txt", "x\n");
    write(&path, "id_rsa", "x\n");
    write(&path, "config.js", &format!("const t = \"{token}\";\n"));
    std::fs::write(path.join("big.bin"), vec![b'a'; 5 * 1024 * 1024 + 1]).unwrap();
    // The run makes the private file committable.
    write(&path, ".gitignore", "\n");
    write(&path, ".env.local", "A=2\n");
    let mut broken = rules_broken(&path, &project);
    broken.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        broken,
        vec![
            (".env.local".to_string(), Rule::PrivateFile),
            ("big.bin".to_string(), Rule::TooBig),
            (
                "config.js".to_string(),
                Rule::SecretContent("a GitHub token")
            ),
            ("id_rsa".to_string(), Rule::SecretName("a private key")),
            ("secrets/new.txt".to_string(), Rule::OffLimits),
        ]
    );
}

#[test]
fn a_rename_out_of_an_off_limits_folder_is_caught_by_its_old_name() {
    let repo = Repo::new("rename");
    repo.write(
        "secrets/key.txt",
        "a long enough line of text that git sees as the same file\n",
    );
    repo.commit("Base");
    let mut project = settings(&repo);
    project.off_limits_files = vec!["secrets".into()];
    let copy = copy_of(&repo, "rename");
    let path = make_copy(&copy).unwrap();
    git(&path, &["mv", "secrets/key.txt", "public-key.txt"]);
    let changed = guard::changed_files(&path).unwrap();
    assert_eq!(
        changed,
        vec![Changed {
            path: "public-key.txt".into(),
            old_path: Some("secrets/key.txt".into()),
            deleted: false,
        }]
    );
    let broken = guard::rules(&path, &project, &changed);
    assert_eq!(broken.len(), 1);
    assert_eq!(broken[0].file, "secrets/key.txt");
    assert_eq!(broken[0].rule, Rule::OffLimits);
}

#[cfg(unix)]
#[test]
fn a_linked_changelog_goes_back_as_a_link_and_its_target_stays() {
    use std::os::unix::fs::symlink;

    // A tracked link the run leaves alone: nothing goes back, the target stays.
    let repo = Repo::new("linked changelog");
    repo.write("docs/CHANGELOG.md", "# Changelog\n\n## 1.0.0\n- First\n");
    symlink("docs/CHANGELOG.md", repo.dir.join("CHANGELOG.md")).unwrap();
    let base = repo.commit("Base");
    let copy = copy_of(&repo, "linked changelog");
    let path = make_copy(&copy).unwrap();
    assert!(std::fs::symlink_metadata(path.join("CHANGELOG.md"))
        .unwrap()
        .file_type()
        .is_symlink());
    let put_back = guard::put_back_version_lines(&path, &settings(&repo), &base).unwrap();
    assert!(put_back.is_empty(), "{put_back:?}");
    assert_eq!(
        std::fs::read_to_string(path.join("docs/CHANGELOG.md")).unwrap(),
        "# Changelog\n\n## 1.0.0\n- First\n"
    );

    // A link pointed elsewhere goes back to where it pointed.
    std::fs::remove_file(path.join("CHANGELOG.md")).unwrap();
    symlink("README.md", path.join("CHANGELOG.md")).unwrap();
    let put_back = guard::put_back_version_lines(&path, &settings(&repo), &base).unwrap();
    assert_eq!(put_back.len(), 1);
    assert_eq!(
        std::fs::read_link(path.join("CHANGELOG.md")).unwrap(),
        Path::new("docs/CHANGELOG.md")
    );

    // A plain changelog the run swapped for a link outside the copy: the
    // outside file is never written, and the changelog is a file again.
    let plain = Repo::new("swapped changelog");
    plain.write("CHANGELOG.md", "# Changelog\n");
    let base = plain.commit("Base");
    let copy = copy_of(&plain, "swapped changelog");
    let path = make_copy(&copy).unwrap();
    let outside = folder("swapped changelog outside");
    write(&outside, "notes.md", "mine\n");
    std::fs::remove_file(path.join("CHANGELOG.md")).unwrap();
    symlink(outside.join("notes.md"), path.join("CHANGELOG.md")).unwrap();
    let put_back = guard::put_back_version_lines(&path, &settings(&plain), &base).unwrap();
    assert_eq!(put_back.len(), 1);
    assert_eq!(
        std::fs::read_to_string(outside.join("notes.md")).unwrap(),
        "mine\n"
    );
    let meta = std::fs::symlink_metadata(path.join("CHANGELOG.md")).unwrap();
    assert!(meta.is_file());
    assert_eq!(
        std::fs::read_to_string(path.join("CHANGELOG.md")).unwrap(),
        "# Changelog\n"
    );

    // A linked version file is left alone, so its target is never written.
    write(&outside, "package.json", "{\n  \"version\": \"2.0.0\"\n}\n");
    symlink(outside.join("package.json"), path.join("package.json")).unwrap();
    let mut project = settings(&plain);
    project.version_files = vec!["package.json".into()];
    guard::put_back_version_lines(&path, &project, &base).unwrap();
    assert_eq!(
        std::fs::read_to_string(outside.join("package.json")).unwrap(),
        "{\n  \"version\": \"2.0.0\"\n}\n"
    );
}

#[test]
fn a_version_put_back_keeps_the_files_other_bytes() {
    let repo = Repo::new("latin-1");
    let file = repo.dir.join("setup.cfg.toml");
    let with = |version: &str| {
        [
            b"[package]\nauthor = \"Ren\xe9\"\nversion = \"" as &[u8],
            version.as_bytes(),
            b"\"\ntitle = \"caf\xe9\"\n",
        ]
        .concat()
    };
    std::fs::write(&file, with("1.0.0")).unwrap();
    let base = repo.commit("Base");
    let copy = copy_of(&repo, "latin-1");
    let path = make_copy(&copy).unwrap();
    std::fs::write(path.join("setup.cfg.toml"), with("1.1.0")).unwrap();
    let mut project = settings(&repo);
    project.version_files = vec!["setup.cfg.toml".into()];
    let put_back = guard::put_back_version_lines(&path, &project, &base).unwrap();
    let now = std::fs::read(path.join("setup.cfg.toml")).unwrap();
    assert_eq!(put_back.len(), 1, "{put_back:?}");
    assert_eq!(now, with("1.0.0"));
}

#[test]
fn links_that_leave_the_copy_are_caught() {
    let repo = Repo::new("links");
    let copy = copy_of(&repo, "links");
    let path = make_copy(&copy).unwrap();
    let outside = folder("links outside");
    write(&outside, "elsewhere.txt", "x\n");
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(outside.join("elsewhere.txt"), path.join("out-link"))
        .and_then(|_| std::os::unix::fs::symlink("README.md", path.join("in-link")));
    #[cfg(windows)]
    let made =
        std::os::windows::fs::symlink_file(outside.join("elsewhere.txt"), path.join("out-link"))
            .and_then(|_| std::os::windows::fs::symlink_file("README.md", path.join("in-link")));
    if made.is_err() {
        // Windows makes links only in developer mode or as an administrator.
        eprintln!("skipped: this system does not let a test make links");
        return;
    }
    let broken = rules_broken(&path, &settings(&repo));
    assert_eq!(broken, vec![("out-link".to_string(), Rule::LinkOutside)]);
}

#[test]
fn version_and_changelog_lines_go_back_and_other_edits_stay() {
    let repo = Repo::new("versions");
    let package = "{\n  \"name\": \"app\",\n  \"version\": \"1.0.0\",\n  \"dependencies\": {\n    \"a\": \"^1.0.0\"\n  }\n}\n";
    repo.write("package.json", package);
    repo.write("CHANGELOG.md", "# Changelog\n\n## 1.0.0\n- First\n");
    let base = repo.commit("Base");
    let mut project = settings(&repo);
    project.version_files = vec!["package.json".into()];
    let copy = copy_of(&repo, "versions");
    let path = make_copy(&copy).unwrap();
    write(
        &path,
        "package.json",
        "{\n  \"name\": \"app\",\n  \"version\": \"1.1.0\",\n  \"dependencies\": {\n    \"a\": \"^1.0.0\",\n    \"left-pad\": \"^1.3.0\"\n  }\n}\n",
    );
    write(
        &path,
        "CHANGELOG.md",
        "# Changelog\n\n## 1.1.0\n- Added left-pad\n\n## 1.0.0\n- First\n",
    );

    let result = guard::check_copy(&path, &project, &base).unwrap();
    assert!(result.passed(), "{}", result.line());
    assert_eq!(
        std::fs::read_to_string(path.join("package.json")).unwrap(),
        "{\n  \"name\": \"app\",\n  \"version\": \"1.0.0\",\n  \"dependencies\": {\n    \"a\": \"^1.0.0\",\n    \"left-pad\": \"^1.3.0\"\n  }\n}\n"
    );
    assert_eq!(
        std::fs::read_to_string(path.join("CHANGELOG.md")).unwrap(),
        "# Changelog\n\n## 1.0.0\n- First\n"
    );
    let files: Vec<(&str, usize)> = result
        .put_back
        .iter()
        .map(|p| (p.file.as_str(), p.lines))
        .collect();
    assert_eq!(files, vec![("CHANGELOG.md", 0), ("package.json", 1)]);

    // A changelog the run started goes again.
    let fresh = Repo::new("versions fresh");
    let fresh_base = fresh.git(&["rev-parse", "HEAD"]);
    let fresh_copy = copy_of(&fresh, "versions fresh");
    let fresh_path = make_copy(&fresh_copy).unwrap();
    write(&fresh_path, "CHANGELOG.md", "# Changelog\n");
    let result = guard::check_copy(&fresh_path, &settings(&fresh), &fresh_base).unwrap();
    assert_eq!(result.put_back.len(), 1);
    assert!(!fresh_path.join("CHANGELOG.md").exists());
}

#[test]
fn the_door_check_answers_for_a_registered_run_only() {
    let repo = Repo::new("door check");
    let base = repo.git(&["rev-parse", "HEAD"]);
    let copy = copy_of(&repo, "door check");
    let path = make_copy(&copy).unwrap();
    let jobs = guard::CheckJobs::default();
    assert_eq!(jobs.answer("1")["passed"], false);
    jobs.put(
        "1",
        guard::CheckJob {
            copy: path.clone(),
            project: settings(&repo),
            base,
        },
    );
    assert_eq!(jobs.answer("1")["passed"], true);
    write(&path, ".env", "A=1\n");
    let answer = jobs.answer("1");
    assert_eq!(answer["passed"], false);
    assert!(
        answer["line"].as_str().unwrap().contains(".env"),
        "{answer}"
    );
    jobs.remove("1");
    assert_eq!(jobs.answer("1")["passed"], false);
}

#[test]
fn changes_in_the_persons_folder_during_a_run_are_listed() {
    let repo = Repo::new("outside");
    repo.write("notes.md", "one\n");
    let before = outside::note(&repo.dir).unwrap();
    let copy = copy_of(&repo, "outside");
    make_copy(&copy).unwrap();
    // XSI's own branch and copy are not the person's changes.
    assert_eq!(
        outside::compare(&before, &outside::note(&repo.dir).unwrap()),
        vec![]
    );
    std::thread::sleep(std::time::Duration::from_millis(20));
    repo.write("notes.md", "one and two\n");
    repo.git(&["branch", "try-this"]);
    let changes = outside::compare(&before, &outside::note(&repo.dir).unwrap());
    assert_eq!(
        changes,
        vec![
            OutsideChange::FileChanged("notes.md".into()),
            OutsideChange::RefAdded("refs/heads/try-this".into()),
        ]
    );
    // Listed, never changed back.
    assert_eq!(
        std::fs::read_to_string(repo.dir.join("notes.md")).unwrap(),
        "one and two\n"
    );
}

#[test]
fn a_push_from_the_copy_never_arrives_and_one_that_did_is_seen() {
    let repo = Repo::new("push");
    let remote = server("push");
    repo.git(&["remote", "add", "origin", &remote.to_string_lossy()]);
    repo.git(&["push", "-q", "origin", "main"]);
    let copy = copy_of(&repo, "push");
    let path = make_copy(&copy).unwrap();
    write(&path, "feature.txt", "new\n");
    let run_commit = commit_all(&path, "Run 1");
    let project = settings(&repo);

    let blocked = safe_env(&repo.dir).unwrap();
    let push = std::process::Command::new("git")
        .arg("-C")
        .arg(&path)
        .args(["push", "origin", "XSI", "XSI:refs/heads/elsewhere"])
        .envs(blocked)
        .output()
        .unwrap();
    assert!(!push.status.success(), "the push must be refused");
    assert_eq!(
        git(&remote, &["for-each-ref"]),
        git(&remote, &["for-each-ref", "refs/heads/main"])
    );
    assert_eq!(
        outside::something_got_out(&project, std::slice::from_ref(&run_commit)),
        GotOut::Nothing
    );

    // Had it got out, under another name, XSI would see it.
    git(&path, &["push", "-q", "origin", "XSI:refs/heads/elsewhere"]);
    match outside::something_got_out(&project, std::slice::from_ref(&run_commit)) {
        GotOut::Out(lines) => assert!(lines.iter().any(|l| l.contains("elsewhere")), "{lines:?}"),
        other => panic!("{other:?}"),
    }
    // A later commit on top still holds the run's.
    write(&path, "more.txt", "more\n");
    commit_all(&path, "On top");
    git(
        &path,
        &["push", "-q", "-f", "origin", "XSI:refs/heads/elsewhere"],
    );
    assert!(matches!(
        outside::something_got_out(&project, std::slice::from_ref(&run_commit)),
        GotOut::Out(_)
    ));
    // Two names on one commit: both are named.
    git(&path, &["push", "-q", "origin", "XSI:refs/heads/another"]);
    match outside::something_got_out(&project, std::slice::from_ref(&run_commit)) {
        GotOut::Out(lines) => {
            assert!(lines.iter().any(|l| l.contains("elsewhere")), "{lines:?}");
            assert!(lines.iter().any(|l| l.contains("another")), "{lines:?}");
        }
        other => panic!("{other:?}"),
    }
    git(&remote, &["update-ref", "-d", "refs/heads/another"]);
    // Under XSI's own name.
    git(&remote, &["update-ref", "-d", "refs/heads/elsewhere"]);
    git(&path, &["push", "-q", "origin", "main:refs/heads/xsi/old"]);
    assert!(matches!(
        outside::something_got_out(&project, &[run_commit]),
        GotOut::Out(_)
    ));

    // A server that cannot be reached is not known, not broken.
    let lost = Repo::new("push lost");
    lost.git(&[
        "remote",
        "add",
        "origin",
        &folder("push lost gone")
            .join("nothing.git")
            .to_string_lossy(),
    ]);
    assert!(matches!(
        outside::something_got_out(&settings(&lost), &[]),
        GotOut::Unknown(_)
    ));
}

#[test]
fn suggestions_read_a_real_project() {
    let repo = Repo::new("suggest");
    repo.write("package.json", "{\"scripts\":{\"test\":\"node --test\"}}");
    repo.write("package-lock.json", "{}");
    let setup = project_copy::suggest_setup(&repo.dir);
    assert_eq!(setup.command, "npm ci");
    let checks = project_copy::suggest_checks(&repo.dir);
    assert_eq!(checks.check, "npm test");
    assert_eq!(checks.single, "node --test {test}");
}

#[test]
fn a_bump_beside_another_edit_goes_back_and_dependency_versions_stay() {
    let repo = Repo::new("versions beside");
    repo.write(
        "package.json",
        "{\n  \"name\": \"app\",\n  \"version\": \"1.0.0\",\n  \"main\": \"index.js\"\n}\n",
    );
    repo.write(
        "Cargo.toml",
        "[package]\nname = \"app\"\nversion = \"1.0.0\"\n\n[dependencies.serde]\nversion = \"1.0\"\n",
    );
    let base = repo.commit("Base");
    // The person's own setting must not join stretches.
    repo.git(&["config", "diff.interHunkContext", "5"]);
    let mut project = settings(&repo);
    project.version_files = vec!["package.json".into(), "Cargo.toml".into()];
    let copy = copy_of(&repo, "versions beside");
    let path = make_copy(&copy).unwrap();
    write(
        &path,
        "package.json",
        "{\n  \"name\": \"app\",\n  \"version\": \"1.1.0\",\n  \"type\": \"module\",\n  \"main\": \"index.js\"\n}\n",
    );
    write(
        &path,
        "Cargo.toml",
        "[package]\nname = \"app\"\nversion = \"1.1.0\"\n\n[dependencies.serde]\nversion = \"1.1\"\n",
    );
    let result = guard::check(&path, &project, &base, &[]).unwrap();
    assert_eq!(result.put_back.len(), 2, "{:?}", result.put_back);
    assert_eq!(
        std::fs::read_to_string(path.join("package.json")).unwrap(),
        "{\n  \"name\": \"app\",\n  \"version\": \"1.0.0\",\n  \"type\": \"module\",\n  \"main\": \"index.js\"\n}\n"
    );
    assert_eq!(
        std::fs::read_to_string(path.join("Cargo.toml")).unwrap(),
        "[package]\nname = \"app\"\nversion = \"1.0.0\"\n\n[dependencies.serde]\nversion = \"1.1\"\n"
    );
    // A base that is not a commit is an error, never a pass, and the
    // changelog stays.
    write(&path, "CHANGELOG.md", "# Changelog\n");
    assert!(guard::check(&path, &project, "not-a-commit", &[]).is_err());
    assert!(guard::check_copy(&path, &project, "not-a-commit").is_err());
    assert!(path.join("CHANGELOG.md").is_file());
}

#[test]
fn a_commit_the_agent_made_itself_is_checked_too() {
    let repo = Repo::new("own commit");
    repo.write("keep/rules.txt", "kept\n");
    repo.write("src/app.js", "one\n");
    let base = repo.commit("Base");
    let mut project = settings(&repo);
    project.off_limits_files = vec!["keep".into()];
    let copy = copy_of(&repo, "own commit");
    let path = make_copy(&copy).unwrap();
    let broken = || guard::check_copy(&path, &project, &base).unwrap().broken;

    write(&path, "src/app.js", "two\n");
    commit_all(&path, "Fine");
    assert_eq!(broken(), []);
    // Off limits, committed: nothing is left to see in the working folder.
    write(&path, "keep/rules.txt", "changed\n");
    commit_all(&path, "Off limits");
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
    let found = broken();
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(
        (found[0].file.as_str(), &found[0].rule),
        ("keep/rules.txt", &Rule::OffLimits)
    );
    git(&path, &["reset", "-q", "--hard", "HEAD~1"]);
    assert_eq!(broken(), []);
    // A secret added and taken out again is still in the history.
    let key = ["-----BEGIN RSA ", "PRIVATE KEY-----\n"].concat();
    write(&path, "src/key.js", &key);
    commit_all(&path, "Add");
    std::fs::remove_file(path.join("src/key.js")).unwrap();
    commit_all(&path, "Take out");
    let found = broken();
    assert!(
        matches!(&found[..], [one] if one.file == "src/key.js" && matches!(one.rule, Rule::SecretContent(_))),
        "{found:?}"
    );
}

#[test]
fn a_lock_git_left_in_the_copy_is_removed_and_the_projects_own_stays() {
    let repo = Repo::new("stale lock");
    let copy = copy_of(&repo, "stale lock");
    let path = make_copy(&copy).unwrap();
    let own = path.join(git(&path, &["rev-parse", "--git-path", "index.lock"]));
    let theirs = repo.dir.join(".git").join("index.lock");
    std::fs::write(&own, "").unwrap();
    std::fs::write(&theirs, "").unwrap();
    write(&path, "half.js", "half\n");
    let cleaned = clean(&copy, "1", &[]).unwrap();
    assert!(cleaned.saved.is_some());
    assert!(!own.exists());
    assert!(theirs.exists(), "the person's own lock is not XSI's");
    assert!(!path.join("half.js").exists());
    std::fs::remove_file(&theirs).unwrap();
}

#[test]
fn a_push_to_a_separate_push_address_is_seen() {
    let repo = Repo::new("push address");
    let fetch = server("push address fetch");
    let push_to = server("push address push");
    repo.git(&["remote", "add", "origin", &fetch.to_string_lossy()]);
    repo.git(&[
        "config",
        "remote.origin.pushurl",
        &push_to.to_string_lossy(),
    ]);
    let copy = copy_of(&repo, "push address");
    let path = make_copy(&copy).unwrap();
    write(&path, "feature.txt", "new\n");
    let run_commit = commit_all(&path, "Run 1");
    let project = settings(&repo);
    assert_eq!(
        outside::something_got_out(&project, std::slice::from_ref(&run_commit)),
        GotOut::Nothing
    );
    git(&path, &["push", "-q", "origin", "XSI:refs/heads/elsewhere"]);
    assert!(
        git(&fetch, &["for-each-ref"]).is_empty(),
        "the push went to the push address"
    );
    match outside::something_got_out(&project, std::slice::from_ref(&run_commit)) {
        GotOut::Out(lines) => assert!(
            lines
                .iter()
                .any(|l| l.contains("elsewhere") && l.contains("push address push")),
            "{lines:?}"
        ),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_copy_moves_by_copying_where_git_cannot_rename_it() {
    let repo = Repo::new("move copy");
    let copy = copy_of(&repo, "move copy");
    let from = make_copy(&copy).unwrap();
    write(&from, "node_modules/a/index.js", "1\n");
    git(&from, &["commit", "-q", "--allow-empty", "-m", "Run 1"]);
    let head = git(&from, &["rev-parse", "HEAD"]);
    let target_folder = folder("move copy target");
    let to = target_folder.join("the project");
    assert_eq!(project_copy::move_by_copy(&repo.dir, &from, &to), Ok(None));
    assert!(!from.exists());
    assert_eq!(git(&to, &["rev-parse", "HEAD"]), head);
    assert!(to.join("node_modules/a/index.js").is_file());
    let listed = worktrees(&repo.dir);
    assert!(
        listed
            .iter()
            .any(|t| t.path.ends_with("move copy target/the project")
                || t.path.ends_with("move copy target\\the project")),
        "{listed:?}"
    );
    assert!(listed.iter().all(|t| t.path.exists()), "{listed:?}");
}

#[test]
fn rebuilding_a_copy_moved_by_hand_saves_its_work_first() {
    let repo = Repo::new("rebuild moved");
    let copy = copy_of(&repo, "rebuild moved");
    make_copy(&copy).unwrap();
    let moved = CopyOf {
        copies: folder("rebuild moved copies 2"),
        ..copy.clone()
    };
    std::fs::remove_dir_all(&moved.copies).unwrap();
    std::fs::rename(&copy.copies, &moved.copies).unwrap();
    write(&moved.path(), "wip.txt", "unfinished\n");
    let rebuilt = rebuild_copy(&moved).unwrap();
    let saved = rebuilt
        .saved
        .expect("the work was saved before the rebuild");
    assert_eq!(
        git(&repo.dir, &["show", &format!("{saved}:wip.txt")]),
        "unfinished"
    );
    assert!(!moved.path().join("wip.txt").exists());
}

#[test]
fn a_second_save_under_one_run_keeps_the_first() {
    let repo = Repo::new("two saves");
    let copy = copy_of(&repo, "two saves");
    let path = make_copy(&copy).unwrap();
    write(&path, "a.txt", "first\n");
    let first = clean(&copy, "5", &[]).unwrap().saved.unwrap();
    write(&path, "a.txt", "second\n");
    let second = clean(&copy, "5", &[]).unwrap().saved.unwrap();
    assert_ne!(first, second);
    assert_eq!(second, format!("{first}-2"));
    assert_eq!(
        git(&repo.dir, &["show", &format!("{first}:a.txt")]),
        "first"
    );
    assert_eq!(
        git(&repo.dir, &["show", &format!("{second}:a.txt")]),
        "second"
    );
}

#[test]
fn a_project_added_again_knows_its_own_xsi_branch() {
    let repo = Repo::new("added again");
    let copy = copy_of(&repo, "added again");
    make_copy(&copy).unwrap();
    // Removed from XSI: the copy goes, the branch stays.
    repo.git(&["worktree", "unlock", &copy.path().to_string_lossy()]);
    repo.git(&[
        "worktree",
        "remove",
        "--force",
        &copy.path().to_string_lossy(),
    ]);
    assert!(!repo.git(&["branch", "--list", "XSI"]).is_empty());
    let copies = folder("added again new copies");
    assert_eq!(
        check_project(&repo.dir, "main", &copies),
        Vec::<String>::new()
    );
}

#[test]
fn making_a_copy_keeps_the_persons_own_worktree_records() {
    let repo = Repo::new("own trees");
    let copy = copy_of(&repo, "own trees");
    let away = folder("own trees away");
    std::fs::remove_dir_all(&away).unwrap();
    repo.git(&[
        "worktree",
        "add",
        "-q",
        "-b",
        "mine",
        &away.to_string_lossy(),
    ]);
    let path = make_copy(&copy).unwrap();
    // The copy deleted by hand, and the person's worktree on a drive that is
    // unplugged: only XSI's record may go.
    std::fs::remove_dir_all(&path).unwrap();
    std::fs::remove_dir_all(&away).unwrap();
    make_copy(&copy).unwrap();
    let listed = worktrees(&repo.dir);
    assert!(
        listed.iter().any(|t| t.branch.as_deref() == Some("mine")),
        "{listed:?}"
    );
    rebuild_copy(&copy).unwrap();
    let listed = worktrees(&repo.dir);
    assert!(
        listed.iter().any(|t| t.branch.as_deref() == Some("mine")),
        "{listed:?}"
    );
}

#[test]
fn a_project_named_like_the_branch_mark_saves_its_work() {
    let repo = Repo::new("mark name");
    let copy = CopyOf {
        name: "branch-made".into(),
        ..copy_of(&repo, "mark name")
    };
    let path = make_copy(&copy).unwrap();
    write(&path, "a.txt", "unfinished\n");
    let saved = clean(&copy, "1", &[]).unwrap().saved.unwrap();
    assert_eq!(saved, "refs/xsi/branch-made/unfinished/1");
    assert_eq!(
        git(&repo.dir, &["show", &format!("{saved}:a.txt")]),
        "unfinished"
    );
}

#[cfg(windows)]
#[test]
fn a_copy_moved_by_copying_keeps_its_junctions_as_junctions() {
    let repo = Repo::new("junctions");
    let copy = copy_of(&repo, "junctions");
    let from = make_copy(&copy).unwrap();
    write(&from, "node_modules/.store/a/index.js", "1\n");
    let made = std::process::Command::new("cmd")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(from.join("node_modules").join("a"))
        .arg(from.join("node_modules").join(".store").join("a"))
        .output()
        .unwrap();
    assert!(made.status.success(), "{made:?}");
    let to = folder("junctions target").join("the project");
    assert_eq!(project_copy::move_by_copy(&repo.dir, &from, &to), Ok(None));
    assert!(!from.exists());
    // Made without developer mode, and pointing into the new place.
    assert!(to.join("node_modules/a/index.js").is_file());
    let points = std::fs::read_link(to.join("node_modules").join("a")).unwrap();
    let points = points.to_string_lossy().to_lowercase().replace('\\', "/");
    let expected = to
        .join("node_modules")
        .join(".store")
        .join("a")
        .to_string_lossy()
        .to_lowercase()
        .replace('\\', "/");
    assert!(points.ends_with(&expected), "{points} for {expected}");
}

/// The outside folder of the junction tests: two files that must survive.
#[cfg(windows)]
fn outside_folder(tag: &str) -> std::path::PathBuf {
    let outside = folder(&format!("{tag} outside"));
    write(&outside, "file.txt", "real\n");
    write(&outside, "sub/deep.txt", "real\n");
    outside
}

#[cfg(windows)]
fn assert_whole(outside: &Path) {
    for file in ["file.txt", "sub/deep.txt"] {
        let text = std::fs::read_to_string(outside.join(file)).unwrap_or_default();
        assert_eq!(text, "real\n", "{file} outside the copy was touched");
    }
}

#[cfg(windows)]
#[test]
fn files_behind_a_junction_out_of_the_copy_are_refused_and_never_deleted() {
    let repo = Repo::new("junction");
    repo.write(".gitignore", "node_modules/\n");
    repo.write("src/a.txt", "a\n");
    repo.commit("Base");
    let copy = copy_of(&repo, "junction");
    let path = make_copy(&copy).unwrap();
    let outside = outside_folder("junction");
    git_fixture::junction(&outside, &path.join("deep/vendor"));
    // Fine: one that stays in the copy, and an ignored one (a linked package).
    git_fixture::junction(&path.join("src"), &path.join("same"));
    git_fixture::junction(&outside, &path.join("node_modules/linked"));
    let broken = rules_broken(&path, &settings(&repo));
    assert_eq!(
        broken,
        vec![("deep/vendor".to_string(), Rule::LinkOutside)],
        "the link once, not each file behind it"
    );

    // Staged, as git takes it for a folder: a reset would delete the files.
    git(&path, &["add", "-A"]);
    assert!(git(&path, &["ls-files"]).contains("deep/vendor/sub/deep.txt"));
    let cleaned = clean(&copy, "1", &[]).unwrap();
    assert_whole(&outside);
    assert!(!path.join("deep/vendor").exists());
    assert!(path.join("node_modules/linked/file.txt").is_file());
    assert!(path.join("src/a.txt").is_file());
    // What is behind the link is not saved as the run's work either.
    if let Some(saved) = cleaned.saved {
        let files = git(&path, &["ls-tree", "-r", "--name-only", &saved]);
        assert!(!files.contains("vendor"), "{files}");
    }

    // A whole repository behind the link: git lists it by the link's name.
    let other = Repo::new("junction other");
    git_fixture::junction(&other.dir, &path.join("lib"));
    assert_eq!(
        rules_broken(&path, &settings(&repo)),
        vec![("lib".to_string(), Rule::LinkOutside)]
    );
    clean(&copy, "2", &[]).unwrap();
    assert!(other.dir.join("README.md").is_file());
    assert!(other.dir.join(".git").is_dir());
}

#[cfg(windows)]
#[test]
fn a_read_only_helper_that_makes_a_junction_loses_the_link_not_the_files() {
    let repo = Repo::new("junction helper");
    repo.write("src/a.txt", "a\n");
    repo.commit("Base");
    let outside = outside_folder("junction helper");
    let before = plan2code_xsi_lib::agent_runner::read_only_guard(&repo.dir).unwrap();
    git_fixture::junction(&outside, &repo.dir.join("vendor"));
    repo.write("src/a.txt", "changed\n");
    let put_back = before.restore().unwrap();
    assert!(put_back.contains(&"src/a.txt".to_string()), "{put_back:?}");
    assert_whole(&outside);
    assert!(!repo.dir.join("vendor").exists());
    assert_eq!(
        std::fs::read_to_string(repo.dir.join("src/a.txt")).unwrap(),
        "a\n"
    );
}

#[cfg(windows)]
#[test]
fn an_ignored_link_in_a_folder_that_replaced_a_file_is_cut_first() {
    let repo = Repo::new("junction replaced");
    repo.write(".gitignore", "node_modules/\n");
    repo.write("lib", "a file\n");
    repo.commit("Base");
    let copy = copy_of(&repo, "junction replaced");
    let path = make_copy(&copy).unwrap();
    let outside = outside_folder("junction replaced");
    std::fs::remove_file(path.join("lib")).unwrap();
    write(&path, "lib/index.js", "1\n");
    git_fixture::junction(&outside, &path.join("lib/node_modules/linked"));
    clean(&copy, "1", &[]).unwrap();
    assert_whole(&outside);
    assert!(path.join("lib").is_file(), "the project's file again");
}

#[cfg(windows)]
#[test]
fn removing_a_copy_and_a_snapshot_leaves_what_a_link_in_them_points_to() {
    let repo = Repo::new("junction removed");
    repo.write(".gitignore", "node_modules/\n");
    repo.commit("Base");
    let copy = copy_of(&repo, "junction removed");
    let path = make_copy(&copy).unwrap();
    let outside = outside_folder("junction removed");
    let work = folder("junction removed work").join("snapshot");
    plan2code_xsi_lib::run::answers::snapshot(&path, &work).unwrap();
    git_fixture::junction(&outside, &work.join("node_modules/linked"));
    plan2code_xsi_lib::run::answers::drop_snapshot(&path, &work);
    git_fixture::junction(&outside, &path.join("node_modules/linked"));
    project_copy::remove_copy(&copy).unwrap();
    assert_whole(&outside);
    assert!(!path.exists() && !work.exists());
    assert_eq!(worktrees(&repo.dir).len(), 1, "git's records went too");
}

/// A folder link at `at` to `points`, of the kind this system makes.
fn link_folder(points: &Path, at: &Path) {
    #[cfg(windows)]
    git_fixture::junction(points, at);
    #[cfg(unix)]
    std::os::unix::fs::symlink(points, at).unwrap();
}

#[test]
fn a_version_file_behind_a_link_out_of_the_copy_is_never_written() {
    let repo = Repo::new("linked version");
    repo.write(
        "packages/app/package.json",
        "{\n  \"version\": \"1.0.0\"\n}\n",
    );
    repo.commit("Base");
    let copy = copy_of(&repo, "linked version");
    let path = make_copy(&copy).unwrap();
    let base = git(&path, &["rev-parse", "HEAD"]);
    let mine = folder("linked version mine");
    let text = "{\n  \"version\": \"2.0.0\"\n}\n";
    write(&mine, "package.json", text);
    std::fs::remove_dir_all(path.join("packages/app")).unwrap();
    link_folder(&mine, &path.join("packages/app"));
    let mut project = settings(&repo);
    project.version_files = vec!["packages/app/package.json".into()];
    let result = guard::check_copy(&path, &project, &base).unwrap();
    assert!(!result.passed(), "the link is refused");
    assert_eq!(
        std::fs::read_to_string(mine.join("package.json")).unwrap(),
        text
    );
}

#[test]
fn nothing_is_committed_while_the_copy_is_on_another_branch() {
    let repo = Repo::new("other branch");
    let copy = copy_of(&repo, "other branch");
    let path = make_copy(&copy).unwrap();
    repo.git(&["branch", "same"]);
    repo.git(&["checkout", "-q", "-b", "feature/login"]);
    repo.write("login.js", "1\n");
    let mine = repo.commit("Login");
    repo.git(&["checkout", "-q", "main"]);
    let jobs = guard::CheckJobs::default();
    jobs.put(
        "run",
        guard::CheckJob {
            copy: path.clone(),
            project: settings(&repo),
            base: git(&path, &["rev-parse", "HEAD"]),
        },
    );
    assert_eq!(jobs.answer("run")["passed"], true);
    // A branch where `XSI` stands: taken back, the files kept.
    git(&path, &["checkout", "-q", "same"]);
    write(&path, "new.js", "1\n");
    assert_eq!(jobs.answer("run")["passed"], true);
    assert_eq!(git(&path, &["symbolic-ref", "--short", "HEAD"]), "XSI");
    assert!(path.join("new.js").is_file());
    // The person's own work: refused, and left alone.
    git(&path, &["checkout", "-q", "feature/login"]);
    let answer = jobs.answer("run");
    assert_eq!(answer["passed"], false);
    assert!(
        answer["line"].as_str().unwrap().contains("feature/login"),
        "{answer}"
    );
    assert_eq!(repo.git(&["rev-parse", "feature/login"]), mine);
}

/// A repository of its own at `at`, with a commit when `committed`.
fn inner_repo(at: &Path, file: &str, committed: bool) {
    std::fs::create_dir_all(at).unwrap();
    git(at, &["init", "-q"]);
    write(at, file, "inner\n");
    if committed {
        commit_all(at, "Inner");
    }
}

#[test]
fn a_repository_inside_the_copy_is_refused_and_its_files_are_saved() {
    let repo = Repo::new("nested");
    let copy = copy_of(&repo, "nested");
    let path = make_copy(&copy).unwrap();
    inner_repo(&path.join("web"), "app.js", true);
    inner_repo(&path.join("web/deep"), "deep.js", true);
    inner_repo(&path.join("fresh one"), "new.js", false);
    write(&path, "own.txt", "own\n");
    let mut broken = rules_broken(&path, &settings(&repo));
    broken.sort_by(|a, b| a.0.cmp(&b.0));
    let both = vec![
        ("fresh one".to_string(), Rule::NestedRepo),
        ("web".to_string(), Rule::NestedRepo),
    ];
    assert_eq!(broken, both);
    // One already staged, as git takes it: only a commit's id.
    git(&path, &["add", "web"]);
    let mut broken = rules_broken(&path, &settings(&repo));
    broken.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(broken, both);

    let saved = clean(&copy, "1", &[]).unwrap().saved.unwrap();
    for (file, text) in [
        ("web/app.js", "inner"),
        ("web/deep/deep.js", "inner"),
        ("fresh one/new.js", "inner"),
        ("own.txt", "own"),
    ] {
        assert_eq!(
            git(&repo.dir, &["show", &format!("{saved}:{file}")]),
            text,
            "{file}"
        );
    }
    assert!(!path.join("web").exists() && !path.join("fresh one").exists());
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
    assert_eq!(git(&path, &["symbolic-ref", "--short", "HEAD"]), "XSI");

    // Committed by the agent itself: caught in the commit too.
    let base = git(&path, &["rev-parse", "HEAD"]);
    inner_repo(&path.join("web"), "app.js", true);
    git(&path, &["add", "web"]);
    git(&path, &["commit", "-q", "-m", "The agent's own"]);
    let found = guard::rules_in_commits(&path, &settings(&repo), &base).unwrap();
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].rule, Rule::NestedRepo);
    assert!(found[0].words().contains("web/.git"));

    // What the words say to do works, also for a name with a space.
    inner_repo(&path.join("fresh one"), "new.js", true);
    git(&path, &["add", "fresh one"]);
    let changed = guard::changed_files(&path).unwrap();
    let broken = guard::rules(&path, &settings(&repo), &changed);
    let words = broken
        .iter()
        .find(|b| b.file == "fresh one")
        .unwrap()
        .words();
    assert!(
        words.contains("--ignore-unmatch -- \":(literal)fresh one\"`"),
        "{words}"
    );
    std::fs::remove_dir_all(path.join("fresh one/.git")).unwrap();
    let unstage = ":(literal)fresh one";
    git(
        &path,
        &[
            "rm",
            "-r",
            "-f",
            "-q",
            "--cached",
            "--ignore-unmatch",
            "--",
            unstage,
        ],
    );
    let broken = rules_broken(&path, &settings(&repo));
    assert!(broken.iter().all(|(f, _)| !f.starts_with("fresh one")));
}

#[test]
fn saving_a_repository_never_reaches_through_a_link() {
    let repo = Repo::new("nested link");
    let copy = copy_of(&repo, "nested link");
    let path = make_copy(&copy).unwrap();
    // To the copy itself, whose `.git` must stay.
    link_folder(&path, &path.join("loop"));
    let outside = folder("nested link outside");
    write(&outside, "file.txt", "real\n");
    inner_repo(&path.join("web"), "app.js", true);
    link_folder(&outside, &path.join("web/out"));
    clean(&copy, "1", &[]).unwrap();
    assert!(path.join(".git").is_file() && path.join("README.md").is_file());
    assert_eq!(
        std::fs::read_to_string(outside.join("file.txt")).unwrap(),
        "real\n"
    );
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
}

#[test]
fn a_helper_can_run_beside_a_repository_with_no_commit() {
    let repo = Repo::new("nested helper");
    inner_repo(&repo.dir.join("fresh"), "new.js", false);
    let before = plan2code_xsi_lib::agent_runner::read_only_guard(&repo.dir).unwrap();
    repo.write("extra.txt", "x\n");
    before.restore().unwrap();
    assert!(!repo.dir.join("extra.txt").exists());
    assert!(repo.dir.join("fresh/new.js").is_file());
}

#[test]
fn a_copy_that_lost_its_git_file_is_repaired_and_its_work_saved() {
    let repo = Repo::new("no git file");
    let copy = copy_of(&repo, "no git file");
    let path = make_copy(&copy).unwrap();
    write(&path, "wip.txt", "unfinished\n");
    std::fs::remove_file(path.join(".git")).unwrap();
    let saved = rebuild_copy(&copy).unwrap().saved.expect("saved first");
    assert_eq!(
        git(&repo.dir, &["show", &format!("{saved}:wip.txt")]),
        "unfinished"
    );
    assert!(path.join(".git").is_file() && !path.join("wip.txt").exists());
    // `clean` finds it repaired too.
    std::fs::remove_file(path.join(".git")).unwrap();
    clean(&copy, "2", &[]).unwrap();
    // A folder where the file was cannot be repaired: nothing is deleted.
    std::fs::remove_file(path.join(".git")).unwrap();
    git(&path, &["init", "-q"]);
    write(&path, "wip.txt", "again\n");
    let why = rebuild_copy(&copy).unwrap_err();
    assert!(why.contains("cannot be saved"), "{why}");
    assert!(path.join("wip.txt").is_file());
}

#[cfg(windows)]
#[test]
fn a_delete_that_stops_halfway_leaves_a_copy_that_can_be_deleted_later() {
    use std::os::windows::fs::OpenOptionsExt;
    let repo = Repo::new("held open");
    let copy = copy_of(&repo, "held open");
    let path = make_copy(&copy).unwrap();
    write(&path, "held.txt", "x\n");
    // Open to nobody else, as a scanner or an editor holds a file.
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(path.join("held.txt"))
        .unwrap();
    rebuild_copy(&copy).unwrap_err();
    assert!(path.join(".git").is_file(), "still a copy of the project");
    drop(held);
    rebuild_copy(&copy).unwrap();
    assert!(path.join("README.md").is_file() && !path.join("held.txt").exists());
}

#[test]
fn a_sparse_checkout_is_refused_and_its_new_files_are_still_saved() {
    let repo = Repo::new("sparse");
    repo.write("in/a.txt", "a\n");
    repo.write("out/b.txt", "b\n");
    repo.commit("Two folders");
    let copy = copy_of(&repo, "sparse");
    let path = make_copy(&copy).unwrap();
    git(&path, &["sparse-checkout", "set", "in"]);
    write(&path, "elsewhere/new.txt", "new\n");
    let saved = clean(&copy, "1", &[]).unwrap().saved.unwrap();
    let files = git(&repo.dir, &["ls-tree", "-r", "--name-only", &saved]);
    assert!(files.contains("elsewhere/new.txt"), "{files}");
    assert!(
        files.contains("out/b.txt"),
        "what is not on disk stays: {files}"
    );
    git(&repo.dir, &["sparse-checkout", "set", "in"]);
    let refused = check_project(&repo.dir, "main", &copy.copies);
    assert!(refused.iter().any(|p| p.contains("sparse")), "{refused:?}");
}

#[test]
fn a_changelog_git_cannot_read_is_never_removed() {
    let repo = Repo::new("changelog unread");
    repo.write("CHANGELOG.md", "# Changes\n");
    repo.write(".gitattributes", "CHANGELOG.md filter=broken\n");
    repo.commit("A changelog");
    let base = repo.git(&["rev-parse", "HEAD"]);
    repo.git(&["config", "filter.broken.smudge", "exit 1"]);
    repo.git(&["config", "filter.broken.required", "true"]);
    let said = guard::put_back_version_lines(&repo.dir, &settings(&repo), &base).unwrap_err();
    assert!(
        said.contains("CHANGELOG.md could not be compared"),
        "{said}"
    );
    assert!(repo.dir.join("CHANGELOG.md").exists());
}

#[test]
fn a_changelog_whose_old_version_is_gone_is_never_removed() {
    let repo = Repo::new("changelog lost");
    repo.write("CHANGELOG.md", "# Changes\n");
    repo.commit("A changelog");
    let base = repo.git(&["rev-parse", "HEAD"]);
    let id = repo.git(&["rev-parse", "HEAD:CHANGELOG.md"]);
    let object = repo.dir.join(".git/objects").join(&id[..2]).join(&id[2..]);
    std::fs::rename(&object, repo.dir.join(".git/away")).unwrap();
    let said = guard::put_back_version_lines(&repo.dir, &settings(&repo), &base).unwrap_err();
    assert!(
        said.contains("CHANGELOG.md could not be compared"),
        "{said}"
    );
    assert!(repo.dir.join("CHANGELOG.md").exists());
}

/* ------------------------------------------------------------ the boards */

const BOARDS: &str = ".plan2code/boards";

/// A board's text, unlike any other's so git pairs no two as a rename.
fn board(words: &str) -> String {
    (1..=8).map(|n| format!("{words} line {n}\n")).collect()
}

fn board_at(name: &str) -> String {
    format!("{BOARDS}/{name}")
}

/// A project that keeps the boards `names`, and its copy.
fn boards_project(tag: &str, names: &[&str]) -> (Repo, std::path::PathBuf) {
    let repo = Repo::new(tag);
    for name in names {
        repo.write(&board_at(name), &board(name));
    }
    repo.write("src/a.js", "1\n");
    repo.commit("The boards");
    let path = make_copy(&copy_of(&repo, tag)).unwrap();
    (repo, path)
}

fn read(path: &Path, file: &str) -> String {
    std::fs::read_to_string(path.join(file)).unwrap()
}

#[test]
fn changed_boards_are_put_back_and_noted_once_and_other_changes_stay() {
    let (repo, path) = boards_project(
        "boards back",
        &[
            "design.canvas",
            "gone.canvas",
            "old.canvas",
            "staged.canvas",
        ],
    );
    let new = "web/.plan2code/boards/new.canvas";
    let picture = "web/.plan2code/boards/0123456789abcdef.pictures/p.jpg";
    write(&path, &board_at("design.canvas"), "changed\n");
    std::fs::remove_file(path.join(board_at("gone.canvas"))).unwrap();
    std::fs::rename(
        path.join(board_at("old.canvas")),
        path.join(board_at("moved.canvas")),
    )
    .unwrap();
    write(&path, &board_at("staged.canvas"), "staged\n");
    git(&path, &["add", "--", &board_at("staged.canvas")]);
    write(&path, new, &board("new"));
    write(&path, picture, "a picture\n");
    write(&path, "src/a.js", "2\n");
    write(&path, "notes.md", "kept\n");

    let names = guard::put_back_boards(&path, &settings(&repo)).unwrap();
    assert_eq!(
        names,
        [
            board_at("design.canvas"),
            board_at("gone.canvas"),
            board_at("moved.canvas"),
            board_at("old.canvas"),
            board_at("staged.canvas"),
            picture.to_string(),
            new.to_string(),
        ]
    );
    for name in [
        "design.canvas",
        "gone.canvas",
        "old.canvas",
        "staged.canvas",
    ] {
        assert_eq!(read(&path, &board_at(name)), board(name), "{name}");
    }
    assert!(!path.join(board_at("moved.canvas")).exists());
    assert!(!path.join(new).exists() && !path.join(picture).exists());
    assert_eq!(read(&path, "src/a.js"), "2\n");
    assert_eq!(read(&path, "notes.md"), "kept\n");
    assert_eq!(git(&path, &["diff", "--cached", "--name-only"]), "");

    let home = folder("boards back home");
    let mut record = RunRecord::start(&home, "p", &settings(&repo), chrono::Utc::now()).unwrap();
    record.note_boards(&names);
    record.note_boards(&names);
    record.note_boards(&[]);
    assert_eq!(
        record.notes,
        ["XSI left out changes to 6 canvas boards (design.canvas, gone.canvas, moved.canvas, old.canvas, staged.canvas, new.canvas): boards are not changed in a run."]
    );
    assert_eq!(
        guard::boards_note(&[board_at("design.canvas")]).unwrap(),
        "XSI left out changes to 1 canvas board (design.canvas): boards are not changed in a run."
    );
    assert_eq!(
        guard::boards_note(&[picture.to_string()]).unwrap(),
        "XSI left out changes to canvas board files: boards are not changed in a run."
    );
}

#[test]
fn a_commit_of_xsis_leaves_boards_out_even_from_the_index() {
    for ignored in [false, true] {
        let tag = format!("boards commit {ignored}");
        let repo = Repo::new(&tag);
        if ignored {
            repo.write(".gitignore", ".plan2code/\n");
        }
        repo.write(&board_at("kept.canvas"), &board("kept"));
        repo.git(&["add", "-f", "--", BOARDS]);
        repo.commit("A board");
        let path = make_copy(&copy_of(&repo, &tag)).unwrap();
        write(&path, &board_at("kept.canvas"), "changed\n");
        write(&path, &board_at("new.canvas"), "new\n");
        git(&path, &["add", "-f", "--", BOARDS]);

        // Only boards changed: nothing to commit, and an empty commit is made.
        assert_eq!(
            commit_changes(&path, "Nothing\n", &[], false).unwrap(),
            None
        );
        let empty = commit_changes(&path, "Empty\n", &[], true)
            .unwrap()
            .unwrap();
        assert_eq!(
            git(&path, &["show", "--name-only", "--format=", &empty]),
            ""
        );

        write(&path, "work.js", "1\n");
        git(&path, &["add", "-f", "--", BOARDS]);
        let commit = commit_changes(&path, "Work\n", &["specs"], false)
            .unwrap()
            .unwrap();
        assert_eq!(
            git(&path, &["show", "--name-only", "--format=", &commit]),
            "work.js",
            "ignored: {ignored}"
        );
        assert_eq!(read(&path, &board_at("kept.canvas")), "changed\n");
    }
}

#[test]
fn a_commit_of_xsis_holds_no_board_a_hook_staged() {
    let repo = Repo::new("boards hook");
    repo.write(&board_at("kept.canvas"), &board("kept"));
    repo.commit("A board");
    let path = make_copy(&copy_of(&repo, "boards hook")).unwrap();
    let hooks = path.join(git(&path, &["rev-parse", "--git-path", "hooks"]));
    write(&hooks, "pre-commit", "#!/bin/sh\ngit add -A\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let all = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(hooks.join("pre-commit"), all).unwrap();
    }
    write(&path, &board_at("kept.canvas"), "changed\n");
    write(&path, &board_at("new.canvas"), "new\n");
    write(&path, "work.js", "1\n");
    let files = |commit: &str| git(&path, &["show", "--name-only", "--format=", commit]);
    let work = commit_changes(&path, "Work\n", &[], false)
        .unwrap()
        .unwrap();
    assert_eq!(files(&work), "work.js");
    assert_eq!(git(&path, &["rev-parse", "HEAD"]), work);
    // The last commit may be empty, and stays so.
    let last = commit_changes(&path, "Last\n", &[], true).unwrap().unwrap();
    assert_eq!(files(&last), "");
    assert_eq!(git(&path, &["rev-parse", "HEAD^"]), work);
    assert_eq!(git(&path, &["diff", "--cached", "--name-only"]), "");
    assert_eq!(read(&path, &board_at("kept.canvas")), "changed\n");
    assert_eq!(read(&path, &board_at("new.canvas")), "new\n");
}

#[test]
fn a_board_that_is_off_limits_is_left_for_the_guard() {
    let cases = [
        (".plan2code/", false),
        (".plan2code/boards/", false),
        (".plan2code/boards/kept.canvas", true),
    ];
    for (n, (entry, other_goes_back)) in cases.into_iter().enumerate() {
        let (repo, path) =
            boards_project(&format!("boards off {n}"), &["kept.canvas", "other.canvas"]);
        let mut project = settings(&repo);
        project.off_limits_files = vec![entry.into()];
        write(&path, &board_at("kept.canvas"), "changed\n");
        write(&path, &board_at("other.canvas"), "changed too\n");
        let names = guard::put_back_boards(&path, &project).unwrap();
        assert_eq!(names.len(), usize::from(other_goes_back), "{entry}");
        assert_eq!(read(&path, &board_at("kept.canvas")), "changed\n");
        assert!(
            rules_broken(&path, &project).contains(&(board_at("kept.canvas"), Rule::OffLimits)),
            "{entry}"
        );
    }
}

#[test]
fn a_board_is_never_put_back_through_a_link() {
    for (n, linked) in [BOARDS, ".plan2code"].into_iter().enumerate() {
        let (repo, path) = boards_project(&format!("boards link {n}"), &["kept.canvas"]);
        let mine = folder(&format!("boards link {n} mine"));
        let under = if linked == BOARDS { "" } else { "boards/" };
        write(&mine, &format!("{under}kept.canvas"), "my own\n");
        write(&mine, &format!("{under}extra.canvas"), "mine too\n");
        std::fs::remove_dir_all(path.join(linked)).unwrap();
        link_folder(&mine, &path.join(linked));

        let names = guard::put_back_boards(&path, &settings(&repo)).unwrap();
        assert!(!names.is_empty());
        assert!(!std::fs::symlink_metadata(path.join(linked))
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(read(&path, &board_at("kept.canvas")), board("kept.canvas"));
        assert!(!path.join(board_at("extra.canvas")).exists());
        assert_eq!(read(&mine, &format!("{under}kept.canvas")), "my own\n");
        assert_eq!(read(&mine, &format!("{under}extra.canvas")), "mine too\n");
        assert_eq!(git(&path, &["status", "--porcelain"]), "");
    }
}

#[test]
fn a_link_inside_a_folder_standing_at_a_boards_name_keeps_what_it_points_to() {
    let (repo, path) = boards_project("boards inner link", &["kept.canvas"]);
    let mine = folder("boards inner link mine");
    write(&mine, "precious.txt", "my own\n");
    let at = path.join(board_at("kept.canvas"));
    std::fs::remove_file(&at).unwrap();
    std::fs::create_dir(&at).unwrap();
    link_folder(&mine, &at.join("link"));

    let names = guard::put_back_boards(&path, &settings(&repo)).unwrap();
    assert!(names.contains(&board_at("kept.canvas")), "{names:?}");
    assert_eq!(read(&path, &board_at("kept.canvas")), board("kept.canvas"));
    assert_eq!(read(&mine, "precious.txt"), "my own\n");
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
}

#[test]
fn a_link_inside_a_folder_standing_at_a_linked_boards_name_keeps_what_it_points_to() {
    let repo = Repo::new("boards linked entry");
    repo.write("target.txt", "kept.canvas");
    let blob = repo.git(&["hash-object", "-w", "target.txt"]);
    // A board git holds as a link.
    let entry = format!("120000,{blob},{}", board_at("kept.canvas"));
    repo.git(&["update-index", "--add", "--cacheinfo", &entry]);
    repo.git(&["commit", "-q", "-m", "A linked board"]);
    let path = make_copy(&copy_of(&repo, "boards linked entry")).unwrap();
    let mine = folder("boards linked entry mine");
    write(&mine, "precious.txt", "my own\n");
    let at = path.join(board_at("kept.canvas"));
    std::fs::remove_file(&at).unwrap();
    std::fs::create_dir(&at).unwrap();
    link_folder(&mine, &at.join("link"));

    let names = guard::put_back_boards(&path, &settings(&repo)).unwrap();
    assert!(names.contains(&board_at("kept.canvas")), "{names:?}");
    assert_eq!(read(&mine, "precious.txt"), "my own\n");
    assert_eq!(git(&path, &["status", "--porcelain"]), "");
}

#[test]
fn saved_unfinished_work_holds_no_board() {
    let repo = Repo::new("boards saved");
    repo.write(&board_at("kept.canvas"), &board("kept.canvas"));
    repo.commit("A board");
    let copy = copy_of(&repo, "boards saved");
    let path = make_copy(&copy).unwrap();
    write(&path, &board_at("kept.canvas"), "changed\n");
    assert_eq!(project_copy::save_unfinished(&copy, "1").unwrap(), None);
    write(&path, "work.js", "1\n");
    let saved = project_copy::save_unfinished(&copy, "1").unwrap().unwrap();
    assert_eq!(
        git(&path, &["diff", "--name-only", "HEAD", &saved]),
        "work.js"
    );
}
