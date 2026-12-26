//! Taking XSI off (Phase 14): `--remove-copies` removes every project's copy
//! and git's record of it, saves unfinished work first, skips a project whose
//! folder is gone and keeps every branch.

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::path::Path;

use git_fixture::{folder, git, write, Repo};
use plan2code_xsi_lib::commands::suggest_folder;
use plan2code_xsi_lib::project_copy::{make_copy, worktrees, CopyOf};
use plan2code_xsi_lib::remove::{note_sign_in_off, remove_copies};
use plan2code_xsi_lib::settings::{
    app_file, load_app, save_app, save_project, AppSettings, ProjectSettings,
};
use plan2code_xsi_lib::try_copy::{self, TryRecord, TryState};

/// Add `repo` to XSI in `home` as `name`, its copy made.
fn added(home: &Path, name: &str, repo: &Repo) -> CopyOf {
    let project = ProjectSettings {
        folder: repo.dir.clone(),
        ..ProjectSettings::default()
    };
    save_project(home, name, &project).unwrap();
    let copy = CopyOf::new(home, &AppSettings::default(), name, &project);
    make_copy(&copy).unwrap();
    copy
}

fn lines(home: &Path) -> (bool, Vec<String>) {
    let mut said = Vec::new();
    let went = remove_copies(home, |line| said.push(line.to_string()));
    (went, said)
}

fn refs(repo: &Repo, prefix: &str) -> Vec<String> {
    repo.git(&["for-each-ref", "--format=%(refname)", prefix])
        .lines()
        .map(str::to_string)
        .collect()
}

#[test]
fn every_copy_goes_with_gits_record_and_its_unfinished_work_is_saved() {
    let home = folder("remove home");
    let one = Repo::new("remove one");
    let two = Repo::new("remove two");
    let first = added(&home, "one", &one);
    let second = added(&home, "two", &two);
    // Work an agent left in the first copy, tracked and untracked.
    write(&first.path(), "README.md", "# Changed by a run\n");
    write(&first.path(), "src/new.js", "export const x = 1;\n");
    let branches_before = (refs(&one, "refs/heads/"), refs(&two, "refs/heads/"));
    assert!(branches_before.0.contains(&"refs/heads/XSI".to_string()));

    let (went, said) = lines(&home);
    assert!(went, "{said:?}");
    assert!(!first.path().exists());
    assert!(!second.path().exists());
    // git lists no copy any more, and every branch is still there.
    for (repo, copy) in [(&one, &first), (&two, &second)] {
        let trees = worktrees(&repo.dir);
        assert_eq!(trees.len(), 1, "{trees:?}");
        assert!(!trees
            .iter()
            .any(|t| t.path.ends_with(copy.path().file_name().unwrap())));
    }
    assert_eq!(
        (refs(&one, "refs/heads/"), refs(&two, "refs/heads/")),
        branches_before
    );
    // The unfinished work is kept under refs/xsi/, with both files.
    let saved = refs(&one, "refs/xsi/one/unfinished/");
    assert_eq!(saved.len(), 1, "{saved:?}");
    assert!(saved[0].contains("/unfinished/remove-"), "{saved:?}");
    assert_eq!(
        git(&one.dir, &["show", &format!("{}:README.md", saved[0])]),
        "# Changed by a run"
    );
    git(
        &one.dir,
        &["cat-file", "-e", &format!("{}:src/new.js", saved[0])],
    );
    // Nothing to save in the second copy, so nothing was saved.
    assert!(refs(&two, "refs/xsi/two/unfinished/").is_empty());
    // One plain line per project and action.
    assert!(
        said.iter()
            .any(|l| l
                .starts_with("one: unfinished work saved under refs/xsi/one/unfinished/remove-"))
    );
    assert!(said
        .iter()
        .any(|l| l.starts_with("one: removed the copy at ")
            && l.ends_with("and git's record of it.")));
    assert!(said
        .iter()
        .any(|l| l.starts_with("two: removed the copy at ")));
    assert_eq!(said.len(), 3, "{said:?}");
    assert!(said.iter().all(|l| !l.contains('\u{2014}')));

    // A second time there is nothing left to do, and that is fine.
    let (went, said) = lines(&home);
    assert!(went, "{said:?}");
    assert_eq!(said, ["one: no copy to remove.", "two: no copy to remove."]);
    assert_eq!(refs(&one, "refs/xsi/one/unfinished/").len(), 1);
}

#[test]
fn a_project_whose_folder_is_gone_is_skipped_with_a_line() {
    let home = folder("remove gone home");
    let kept = Repo::new("remove kept");
    let gone = Repo::new("remove gone");
    let copy = added(&home, "kept", &kept);
    let left = added(&home, "gone", &gone);
    std::fs::remove_dir_all(&gone.dir).unwrap();
    std::fs::remove_dir_all(left.path()).unwrap();

    let (went, said) = lines(&home);
    assert!(went, "{said:?}");
    assert!(!copy.path().exists());
    assert_eq!(said.len(), 2, "{said:?}");
    assert!(
        said[0].starts_with("gone: skipped, its folder "),
        "{said:?}"
    );
    assert!(said[0].ends_with(" is gone."), "{said:?}");
    assert!(
        said[1].starts_with("kept: removed the copy at "),
        "{said:?}"
    );
}

#[test]
fn a_folder_in_the_way_that_is_not_the_copy_is_left_and_fails() {
    let home = folder("remove in the way home");
    let repo = Repo::new("remove in the way");
    let other = Repo::new("remove in the way other");
    let project = ProjectSettings {
        folder: repo.dir.clone(),
        ..ProjectSettings::default()
    };
    save_project(&home, "p", &project).unwrap();
    let copy = CopyOf::new(&home, &AppSettings::default(), "p", &project);
    // Another repository's worktree sits where the copy would be.
    std::fs::create_dir_all(copy.path().parent().unwrap()).unwrap();
    other.git(&[
        "worktree",
        "add",
        "-q",
        &copy.path().to_string_lossy(),
        "-b",
        "mine",
    ]);

    let (went, said) = lines(&home);
    assert!(!went, "{said:?}");
    assert!(
        copy.path().join("README.md").is_file(),
        "the person's folder stays"
    );
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(
        said[0].starts_with("p: the copy was not removed: "),
        "{said:?}"
    );
}

#[test]
fn no_projects_is_one_line_and_the_sign_in_setting_is_noted_off() {
    let home = folder("remove empty home");
    let (went, said) = lines(&home);
    assert!(went);
    assert_eq!(
        said,
        ["XSI has no projects, so there is no copy to remove."]
    );
    // No settings file: nothing is written.
    note_sign_in_off(&home).unwrap();
    assert!(!app_file(&home).exists());
    let app = AppSettings {
        start_at_sign_in: true,
        asked_about_sign_in: true,
        ..AppSettings::default()
    };
    save_app(&home, &app).unwrap();
    note_sign_in_off(&home).unwrap();
    let saved = load_app(&home).unwrap();
    assert!(!saved.start_at_sign_in);
    assert!(saved.asked_about_sign_in);
}

#[test]
fn a_copy_with_files_whose_project_is_away_counts_as_not_removed() {
    let home = folder("remove away home");
    let away = Repo::new("remove away");
    let copy = added(&home, "away", &away);
    std::fs::rename(&away.dir, away.dir.with_extension("unplugged")).unwrap();
    let (went, said) = lines(&home);
    assert!(!went, "{said:?}");
    assert!(copy.path().join("README.md").is_file());
    assert!(said[0].contains("cannot be saved"), "{said:?}");
}

#[test]
fn a_damaged_project_file_fails_the_removal_every_time() {
    let home = folder("remove damaged home");
    let repo = Repo::new("remove damaged");
    let copy = added(&home, "damaged", &repo);
    let file = plan2code_xsi_lib::settings::project_file(&home, "damaged");
    std::fs::write(file, "{ nope").unwrap();
    for _ in 0..2 {
        let (went, said) = lines(&home);
        assert!(!went, "{said:?}");
        assert!(copy.path().join("README.md").is_file());
    }
}

#[test]
fn a_copy_no_project_owns_counts_as_not_removed() {
    let home = folder("remove orphan home");
    let repo = Repo::new("remove orphan");
    let copy = added(&home, "orphan", &repo);
    std::fs::remove_file(plan2code_xsi_lib::settings::project_file(&home, "orphan")).unwrap();
    let (went, said) = lines(&home);
    assert!(!went, "{said:?}");
    assert!(copy.path().join("README.md").is_file());
    assert!(said[0].contains("belongs to no project"), "{said:?}");
}

#[test]
fn a_checkout_for_suggestions_left_by_a_crash_holds_nothing_up() {
    let home = folder("remove suggest home");
    let repo = Repo::new("remove suggest");
    let copy = added(&home, "suggest", &repo);
    let left = suggest_folder(&copy.copies, "suggest", "suggest-1a2b");
    repo.git(&[
        "worktree",
        "add",
        "-q",
        "--detach",
        &left.to_string_lossy(),
        "main",
    ]);
    assert!(left.join("README.md").is_file());
    let (went, said) = lines(&home);
    assert!(went, "{said:?}");
}

#[test]
fn a_try_copy_goes_before_the_projects_own_copy() {
    let home = folder("remove try home");
    let repo = Repo::new("remove try");
    let copy = added(&home, "proj", &repo);
    let copies = load_app(&home).unwrap().copies_folder(&home);
    let path = try_copy::try_folder(&copies, "proj", 3);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let head = repo.git(&["rev-parse", "HEAD"]);
    repo.git(&[
        "worktree",
        "add",
        "--detach",
        &path.display().to_string(),
        &head,
    ]);
    let record = TryRecord {
        path: path.clone(),
        head,
        state: TryState::Ready,
        setup_command: String::new(),
        includes: vec![],
        started: chrono::Utc::now(),
    };
    try_copy::save(&home, "proj", 3, &record).unwrap();
    assert_eq!(worktrees(&repo.dir).len(), 3);

    let (went, said) = lines(&home);
    assert!(went, "{said:?}");
    assert!(!path.exists());
    assert!(!try_copy::try_file(&home, "proj", 3).exists());
    assert!(!copy.path().exists());
    assert_eq!(worktrees(&repo.dir).len(), 1);
    assert!(said.contains(&"proj: removed the try copy of run 3.".to_string()));
}
