//! What the window shows of runs and what its presses do (Phase 12).

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use git_fixture::{commit_all, folder, git, write, Repo};
use plan2code_xsi_lib::actions::{
    self, approval_plan, delete_entry, delete_kept, delete_leftover, delete_project_data,
    move_leftover, newer_runs, pause_length, put_back, reject_run, remove_project, run_now,
    save_app_settings, take_back, AppPatch,
};
use plan2code_xsi_lib::clock::{Clock, SystemClock};
use plan2code_xsi_lib::commands::{add, project_view, state_view, Window};
use plan2code_xsi_lib::door::Door;
use plan2code_xsi_lib::line::{LineBook, PauseLength};
use plan2code_xsi_lib::project_copy::{make_copy, worktrees, CopyOf};
use plan2code_xsi_lib::rebuild::{join_stack, load_runs, save_run, Place};
use plan2code_xsi_lib::repair::RunCommits;
use plan2code_xsi_lib::run::answers::{AnswerRow, Group, JoinedRow};
use plan2code_xsi_lib::run::ending::EndKind;
use plan2code_xsi_lib::run::idea::{save_leftovers, Leftover, Leftovers};
use plan2code_xsi_lib::run::infographic::{Drawing, INFOGRAPHIC_FILE};
use plan2code_xsi_lib::run::record::{
    Ending, FileGroup, RunRecord, RunSummary, StepTry, WarningRow,
};
use plan2code_xsi_lib::run::{run_dir, Step};
use plan2code_xsi_lib::run_log;
use plan2code_xsi_lib::scheduler::{RealAgents, Scheduler, Shared};
use plan2code_xsi_lib::settings::{
    load_app, load_projects, project_file, save_project, ProjectSettings,
};
use plan2code_xsi_lib::views;

fn scheduler(home: &Path) -> Arc<Scheduler> {
    let clock: Arc<dyn Clock> = Arc::new(SystemClock);
    let door = Door::start().unwrap();
    Scheduler::new(Shared {
        home: home.to_path_buf(),
        line: Arc::new(LineBook::open(home, Arc::clone(&clock)).unwrap()),
        clock,
        door: Arc::clone(&door),
        jobs: Default::default(),
        desk: Default::default(),
        agents: Arc::new(RealAgents {
            home: home.to_path_buf(),
            door,
        }),
        skills: Default::default(),
        timing: Default::default(),
        build: Default::default(),
    })
}

struct Project {
    window: Window,
    home: PathBuf,
    repo: Repo,
    name: String,
    copy: CopyOf,
    settings: ProjectSettings,
}

impl Project {
    fn new(tag: &str) -> Project {
        let home = folder(&format!("{tag} home"));
        let repo = Repo::new(tag);
        repo.write("a.txt", "one\ntwo\n");
        commit_all(&repo.dir, "The project");
        let name = add(&home, &repo.dir).unwrap().name.unwrap();
        let mut settings = load_projects(&home).0[&name].clone();
        settings.agent = "claude".into();
        save_project(&home, &name, &settings).unwrap();
        let app = load_app(&home).unwrap();
        let copy = CopyOf::new(&home, &app, &name, &settings);
        make_copy(&copy).unwrap();
        let scheduler = scheduler(&home);
        let window = Window {
            home: home.clone(),
            door: Some(Arc::clone(&scheduler.shared.door)),
            scheduler: Some(scheduler),
            suggesting: Default::default(),
            trying: Default::default(),
        };
        Project {
            window,
            home,
            repo,
            name,
            copy,
            settings,
        }
    }

    /// A finished run on top of `XSI` that changes `file`.
    fn run(&self, number: u32, file: &str, text: &str) {
        self.run_with(
            number,
            &[(file, text)],
            RunSummary {
                summary: format!("What run {number} did."),
                ..RunSummary::default()
            },
        );
    }

    /// A finished run that changes several files and wrote `summary`.
    fn run_with(&self, number: u32, files: &[(&str, &str)], summary: RunSummary) {
        let path = self.copy.path();
        let base = git(&path, &["rev-parse", "HEAD"]);
        for (file, text) in files {
            write(&path, file, text);
        }
        let head = commit_all(&path, &format!("Run {number}"));
        join_stack(
            &self.home,
            &self.name,
            number,
            &RunCommits {
                base,
                head,
                message: format!("Run {number}"),
            },
        )
        .unwrap();
        let record = RunRecord {
            number,
            project: self.name.clone(),
            settings: self.settings.clone(),
            idea: Some(format!("Idea {number}")),
            goal: Some("Faster".into()),
            summary: Some(summary),
            started: Some(Utc::now()),
            ended: Some(Utc::now()),
            ending: Some(Ending {
                kind: EndKind::Finished,
                reason: "Every step finished.".into(),
                step: None,
            }),
            ..RunRecord::default()
        };
        record.save(&self.home).unwrap();
        run_log::note_run(&self.home, &record).unwrap();
    }

    fn edit_record(&self, number: u32, change: impl FnOnce(&mut RunRecord)) {
        let mut record = RunRecord::load(&self.home, &self.name, number)
            .unwrap()
            .unwrap();
        change(&mut record);
        record.save(&self.home).unwrap();
    }

    fn place(&self, number: u32) -> Place {
        load_runs(&self.home, &self.name).unwrap()[&number]
            .stack
            .place
    }
}

#[test]
fn the_overview_puts_what_needs_the_person_on_top() {
    let project = Project::new("overview");
    let empty = views::overview(&project.window).unwrap();
    assert_eq!(empty["needs"].as_array().unwrap().len(), 0);
    assert_eq!(empty["projects"][0]["state"], "Off");

    project.run(1, "a.txt", "one\nchanged\n");
    let seen = views::overview(&project.window).unwrap();
    assert_eq!(seen["needs"][0]["kind"], "judge");
    assert_eq!(seen["needs"][0]["run"], 1);
    assert!(seen["needs"][0]["words"]
        .as_str()
        .unwrap()
        .contains("Idea 1"));

    // Run now during a pause still joins the line, and can be taken back.
    actions::pause(&project.window, PauseLength::Day).unwrap();
    let paused = views::overview(&project.window).unwrap();
    assert!(paused["pause"]["words"]
        .as_str()
        .unwrap()
        .starts_with("Paused until"));
    assert_eq!(paused["projects"][0]["state"], "Off");
    let pressed = run_now(&project.window, &project.name, false).unwrap();
    assert_eq!(pressed["result"], "inLine", "{pressed}");
    let lined = views::overview(&project.window).unwrap();
    assert_eq!(lined["projects"][0]["press"], true);
    assert_eq!(lined["projects"][0]["place"], 1);
    assert!(take_back(&project.window, &project.name).unwrap());
    actions::resume(&project.window).unwrap();
    assert!(views::overview(&project.window).unwrap()["pause"].is_null());
    assert!(pause_length("month", None).is_err());
}

#[test]
fn the_judging_page_lists_the_run_and_its_changes() {
    let project = Project::new("judge");
    project.run(1, "a.txt", "one\nchanged\n");
    project.run(2, "new file.txt", "hello\n");
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["waiting"], true);
    assert_eq!(page["canReject"], true);
    assert_eq!(page["summary"], "What run 1 did.");
    assert_eq!(page["otherRuns"][0]["run"], 2);
    assert_eq!(page["otherRuns"][0]["approved"], false);
    let files = views::changes(&project.window, &project.name, 1).unwrap();
    assert_eq!(files[0]["path"], "a.txt");
    assert_eq!(files[0]["added"], 1);
    assert_eq!(files[0]["status"], "modified");
    let second = views::changes(&project.window, &project.name, 2).unwrap();
    assert_eq!(second[0]["status"], "added");
    let diff = views::file_diff(&project.window, &project.name, 2, "new file.txt").unwrap();
    assert!(diff.contains("+hello"), "{diff}");
    let plan = approval_plan(&project.window, &project.name, &[1]).unwrap();
    assert!(plan["branch"].as_str().unwrap().starts_with("xsi-1-idea-1"));
}

#[test]
fn the_judging_page_says_whether_the_run_has_an_infographic() {
    let project = Project::new("judge infographic");
    project.run(1, "a.txt", "one\nchanged\n");
    let (window, name) = (&project.window, &project.name);
    // A run from before there were any: no button, and no note about it.
    let page = views::judge(window, name, 1).unwrap();
    assert_eq!(page["infographic"], false);
    assert!(!page["notes"].to_string().contains("infographic"));
    assert!(views::infographic(window, name, 1).is_err());

    // Not drawn: the page says why.
    project.edit_record(1, |r| {
        r.infographic = Some(Drawing {
            drawn: false,
            why: "it took too long.".into(),
        })
    });
    let page = views::judge(window, name, 1).unwrap();
    assert_eq!(page["infographic"], false);
    assert!(page["notes"].to_string().contains("it took too long."));

    let file = run_dir(&project.home, name, 1).join(INFOGRAPHIC_FILE);
    std::fs::write(&file, "<html>picture</html>").unwrap();
    project.edit_record(1, |r| {
        r.infographic = Some(Drawing {
            drawn: true,
            why: String::new(),
        })
    });
    assert_eq!(views::judge(window, name, 1).unwrap()["infographic"], true);
    assert_eq!(
        views::infographic(window, name, 1).unwrap(),
        "<html>picture</html>"
    );
}

fn group(name: &str, files: &[&str]) -> FileGroup {
    FileGroup {
        name: name.into(),
        line: format!("{name} changed."),
        files: files.iter().map(|f| f.to_string()).collect(),
    }
}

fn names(page: &serde_json::Value) -> Vec<String> {
    page["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["name"].as_str().unwrap().to_string())
        .collect()
}

fn files_of(page: &serde_json::Value, group: usize) -> Vec<String> {
    page["groups"][group]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f.as_str().unwrap().to_string())
        .collect()
}

#[test]
fn an_old_summary_still_shows_with_the_files_split_by_xsi() {
    let project = Project::new("judge old summary");
    project.run_with(
        1,
        &[
            ("src/app.rs", "fn main() {}\n"),
            ("tests/app.rs", "// test\n"),
            ("docs/guide.md", "# Guide\n"),
            ("Makefile", "all:\n"),
        ],
        RunSummary {
            summary: "What run 1 did.".into(),
            ..RunSummary::default()
        },
    );
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["account"]["missing"], true);
    assert_eq!(page["summary"], "What run 1 did.");
    assert_eq!(page["groupsBy"], "xsi");
    assert_eq!(names(&page), ["Tests", "Docs", "Code", "The rest"]);
    assert_eq!(files_of(&page, 0), ["tests/app.rs"]);
    assert_eq!(files_of(&page, 1), ["docs/guide.md"]);
    assert_eq!(files_of(&page, 2), ["src/app.rs"]);
    assert_eq!(files_of(&page, 3), ["Makefile"]);
    assert!(page["flag"].is_null());
    assert!(page["builtOn"].is_null());
    assert_eq!(page["waitingCount"], 0);
    assert!(page["nextRun"].is_null());
    assert!(page["otherRuns"].is_array());
}

#[test]
fn groups_are_checked_against_the_real_changed_files() {
    let project = Project::new("judge groups");
    project.run_with(
        1,
        &[("one.rs", "1\n"), ("two.rs", "2\n"), ("three.rs", "3\n")],
        RunSummary {
            summary: "What run 1 did.".into(),
            different: "It is different.".into(),
            where_to_look: "Look here.".into(),
            groups: vec![
                group("First", &["one.rs", "not-changed.rs", "one.rs"]),
                group("Second", &["not-changed.rs"]),
                group("Third", &["one.rs", "two.rs"]),
            ],
            ..RunSummary::default()
        },
    );
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["account"]["missing"], false);
    assert_eq!(page["account"]["different"], "It is different.");
    assert_eq!(page["account"]["whereToLook"], "Look here.");
    assert_eq!(page["groupsBy"], "run");
    // The group left empty is gone, a file already placed stays where it was
    // first placed, and the file in no group lands under Other files.
    assert_eq!(names(&page), ["First", "Third", "Other files"]);
    assert_eq!(files_of(&page, 0), ["one.rs"]);
    assert_eq!(files_of(&page, 1), ["two.rs"]);
    assert_eq!(files_of(&page, 2), ["three.rs"]);
    assert_eq!(
        page["groups"][2]["line"],
        "Files the run changed without placing them in a group."
    );
}

#[test]
fn groups_without_an_account_still_read_as_the_runs() {
    let project = Project::new("judge groups only");
    project.run_with(
        1,
        &[("one.rs", "1\n")],
        RunSummary {
            summary: "What run 1 did.".into(),
            groups: vec![group("Only", &["one.rs"])],
            ..RunSummary::default()
        },
    );
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["account"]["missing"], true);
    assert_eq!(page["groupsBy"], "run");
    assert_eq!(names(&page), ["Only"]);
}

#[test]
fn the_flag_counts_doubts_and_ignores_routine_choices() {
    let project = Project::new("judge flag");
    project.run(1, "a.txt", "one\nchanged\n");
    let row = |group: Group| JoinedRow {
        row: AnswerRow {
            step: "plan".into(),
            question: "Which?".into(),
            answer: "This".into(),
            ..AnswerRow::default()
        },
        mark: String::new(),
        added_by_xsi: false,
        new_package: false,
        challenge: None,
        not_challenged: false,
        group,
    };
    let save = |rows: Vec<JoinedRow>| {
        let record = RunRecord::load(&project.home, &project.name, 1)
            .unwrap()
            .unwrap();
        std::fs::write(
            record.dir(&project.home).join("answers.json"),
            serde_json::to_string(&rows).unwrap(),
        )
        .unwrap();
    };
    save(vec![row(Group::Routine), row(Group::Routine)]);
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert!(page["flag"].is_null(), "{}", page["flag"]);

    save(vec![
        row(Group::Routine),
        row(Group::Choice),
        row(Group::Marked),
    ]);
    project.edit_record(1, |r| {
        r.build.warnings.push(WarningRow {
            phase: 2,
            text: "Check this.".into(),
        })
    });
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["flag"]["choices"], 2);
    assert_eq!(page["flag"]["warnings"], 1);
    assert_eq!(page["flag"]["unsure"], 0);
    assert_eq!(page["flag"]["words"], "2 choices to check, 1 warning");
}

#[test]
fn a_run_stacked_on_waiting_runs_says_so_and_names_the_next() {
    let project = Project::new("judge stacked");
    project.run(1, "one.txt", "1\n");
    project.run(2, "two.txt", "2\n");
    project.run(3, "three.txt", "3\n");
    let third = views::judge(&project.window, &project.name, 3).unwrap();
    assert_eq!(third["builtOn"]["runs"], serde_json::json!([1, 2]));
    assert_eq!(
        third["builtOn"]["words"],
        "Built on runs 1 and 2, which also wait. Try it includes them."
    );
    assert_eq!(third["waitingCount"], 2);
    assert_eq!(third["nextRun"], 1);
    let second = views::judge(&project.window, &project.name, 2).unwrap();
    assert_eq!(
        second["builtOn"]["words"],
        "Built on run 1, which also waits. Try it includes it."
    );
    assert_eq!(second["waitingCount"], 2);
    assert_eq!(second["nextRun"], 3);
    let first = views::judge(&project.window, &project.name, 1).unwrap();
    assert!(first["builtOn"].is_null());
    assert_eq!(first["nextRun"], 2);
}

#[test]
fn an_approved_run_can_still_be_rejected_from_its_page() {
    let project = Project::new("reject approved");
    project.run(1, "a.txt", "one\nchanged\n");
    let mut run = load_runs(&project.home, &project.name).unwrap()[&1].clone();
    run.stack.approved = true;
    save_run(&project.home, &project.name, 1, &run).unwrap();
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["waiting"], false);
    assert_eq!(page["canReject"], true);
    // Its page can be reached for as long as it is on the branch.
    let listed = || views::overview(&project.window).unwrap()["projects"][0]["approved"].clone();
    assert_eq!(listed(), serde_json::json!([1]));
    reject_run(&project.window, &project.name, 1, "not-now").unwrap();
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["canReject"], false);
    assert_eq!(listed(), serde_json::json!([]));
    // Put back, it has to be judged again.
    put_back(&project.window, &project.name, 1).unwrap();
    let mut run = load_runs(&project.home, &project.name).unwrap()[&1].clone();
    assert!(!run.stack.approved);
    run.stack.place = Place::OnStack;
    save_run(&project.home, &project.name, 1, &run).unwrap();
    let page = views::judge(&project.window, &project.name, 1).unwrap();
    assert_eq!(page["waiting"], true);
}

#[test]
fn a_second_worktree_of_a_project_is_not_added() {
    let project = Project::new("two worktrees");
    let second = project.repo.dir.with_extension("second");
    project.repo.git(&[
        "worktree",
        "add",
        "-q",
        "-b",
        "side",
        second.to_str().unwrap(),
    ]);
    let added = add(&project.home, &second).unwrap();
    assert!(added.name.is_none());
    assert!(
        added.problems.iter().any(|p| p.contains("same repository")),
        "{:?}",
        added.problems
    );
}

#[test]
fn the_judging_page_says_when_nobody_looked_for_missed_marks() {
    let project = Project::new("judge marks");
    project.run(1, "a.txt", "one\nchanged\n");
    let said = |checked: bool, failed: bool| {
        let mut record = RunRecord::load(&project.home, &project.name, 1)
            .unwrap()
            .unwrap();
        record.marks_checked = checked;
        record.marks_check_failed = failed;
        record.save(&project.home).unwrap();
        views::judge(&project.window, &project.name, 1)
            .unwrap()
            .to_string()
            .contains("not checked for missed marks")
    };
    assert!(!said(true, false));
    assert!(said(true, true), "it gave no answer twice");
    assert!(said(false, false));
}

#[test]
fn a_rejected_run_is_kept_and_put_back_or_deleted() {
    let project = Project::new("kept");
    project.run(1, "a.txt", "one\nfirst\n");
    project.run(2, "a.txt", "one\nsecond\n");
    let name = &project.name;
    assert_eq!(newer_runs(&project.window, name, 1).unwrap(), [2]);
    assert!(reject_run(&project.window, name, 1, "because").is_err());
    reject_run(&project.window, name, 1, "not-now").unwrap();
    let kept = views::kept(&project.window, name).unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0]["kind"], "Rejected");
    assert_eq!(kept[0]["canPutBack"], true);
    assert!(kept[0]["size"].as_u64().unwrap() > 0);
    put_back(&project.window, name, 1).unwrap();
    assert_eq!(project.place(1), Place::Aside);

    // A run that waits for the person is never deleted.
    assert!(delete_kept(&project.window, name, &[2]).is_err());
    // Nor one whose commits still have to be put aside: its folder says so.
    let mut record = RunRecord::load(&project.home, name, 1).unwrap().unwrap();
    record.work_left = Some(EndKind::BrokePartway);
    record.save(&project.home).unwrap();
    let why = delete_kept(&project.window, name, &[1]).unwrap_err();
    assert!(why.contains("not put aside yet"), "{why}");
    record.work_left = None;
    record.save(&project.home).unwrap();
    delete_kept(&project.window, name, &[1]).unwrap();
    assert!(!load_runs(&project.home, name).unwrap().contains_key(&1));
    let log = views::log_view(&project.window, name).unwrap();
    assert_eq!(
        log["entries"].as_array().unwrap().len(),
        2,
        "the entry stays"
    );
    delete_entry(&project.window, name, 1).unwrap();
    let log = views::log_view(&project.window, name).unwrap();
    assert_eq!(log["entries"].as_array().unwrap().len(), 1);
    assert_eq!(log["entries"][0]["ending"], "Finished");
}

#[test]
fn a_deleted_entry_lets_its_idea_be_tried_again() {
    use plan2code_xsi_lib::run::idea::{load_leftovers, may_come_back, ComeBack, Now};
    let project = Project::new("tried again");
    project.run(1, "a.txt", "one\nfirst\n");
    let name = &project.name;
    let mut record = RunRecord::load(&project.home, name, 1).unwrap().unwrap();
    record.idea.get_or_insert("Sort the list".into());
    record.save(&project.home).unwrap();
    plan2code_xsi_lib::run_log::note_run(&project.home, &record).unwrap();
    let idea = record.idea.clone().unwrap();
    reject_run(&project.window, name, 1, "wrong-idea").unwrap();
    let may = || {
        let ended = load_leftovers(&project.home, name).unwrap().ended;
        let now = Now {
            goals: &[],
            project_commit: "",
            person_ideas: &[],
        };
        may_come_back(&idea, &ended, &now)
    };
    assert!(matches!(may(), ComeBack::No(_)));
    delete_entry(&project.window, name, 1).unwrap();
    assert_eq!(may(), ComeBack::Yes(None));
}

#[test]
fn an_idea_put_off_with_not_now_may_be_picked_whatever_ended_it_before() {
    use plan2code_xsi_lib::run::idea::{
        load_leftovers, may_come_back, ComeBack, EndedIdea, EndedWhy, Now,
    };
    let project = Project::new("not now again");
    project.run(1, "a.txt", "one\nfirst\n");
    let name = &project.name;
    let mut record = RunRecord::load(&project.home, name, 1).unwrap().unwrap();
    record.idea.get_or_insert("Sort the list".into());
    record.save(&project.home).unwrap();
    let idea = record.idea.clone().unwrap();
    // Refused before, then put back on the person's list and built.
    let mut leftovers = Leftovers::default();
    leftovers.end_idea(EndedIdea {
        idea: idea.clone(),
        why: EndedWhy::RejectedWrongIdea,
        reason: String::new(),
        run: 0,
        goals: vec![],
        project_commit: String::new(),
    });
    save_leftovers(&project.home, name, &leftovers).unwrap();
    reject_run(&project.window, name, 1, "not-now").unwrap();
    let after = load_leftovers(&project.home, name).unwrap();
    assert!(after.leftovers.iter().any(|l| l.idea == idea));
    let now = Now {
        goals: &[],
        project_commit: "",
        person_ideas: &[],
    };
    assert_eq!(
        may_come_back(&idea, &after.ended, &now),
        ComeBack::Yes(None)
    );
}

#[test]
fn leftovers_move_to_my_ideas_or_go() {
    let project = Project::new("leftovers");
    let leftover = |idea: &str| Leftover {
        idea: idea.into(),
        goal: String::new(),
        reason: "lost".into(),
        run: 1,
        cut_from: None,
    };
    let leftovers = Leftovers {
        leftovers: vec![leftover("Faster"), leftover("Smaller")],
        ..Leftovers::default()
    };
    save_leftovers(&project.home, &project.name, &leftovers).unwrap();
    move_leftover(&project.window, &project.name, "Faster").unwrap();
    delete_leftover(&project.window, &project.name, "Smaller").unwrap();
    assert_eq!(
        load_projects(&project.home).0[&project.name].ideas,
        ["Faster"]
    );
    let log = views::log_view(&project.window, &project.name).unwrap();
    assert_eq!(log["leftovers"].as_array().unwrap().len(), 0);
}

#[test]
fn the_app_settings_stay_in_their_bounds() {
    let project = Project::new("settings");
    let patch = AppPatch {
        runs_at_once: Some(9),
        usage_rule: Some(false),
        usage_percent: Some(0),
    };
    save_app_settings(&project.window, &patch).unwrap();
    let view = views::app_settings(&project.window).unwrap();
    assert_eq!(view["runsAtOnce"], 3);
    assert_eq!(view["usageRule"], false);
    assert_eq!(view["usagePercent"], 1);
    assert_eq!(view["runGoing"], false);
}

#[test]
fn a_project_whose_folder_is_gone_can_be_removed_once_its_copy_is_gone_too() {
    let project = Project::new("folder gone");
    let name = project.name.clone();
    std::fs::rename(&project.repo.dir, project.repo.dir.with_extension("moved")).unwrap();
    // With a copy on disk its files are protected: nothing is removed.
    remove_project(&project.window, &name).unwrap_err();
    assert!(project.copy.path().join("README.md").is_file());
    assert!(!load_projects(&project.home).0.is_empty());
    std::fs::remove_dir_all(project.copy.path()).unwrap();
    remove_project(&project.window, &name).unwrap();
    assert!(load_projects(&project.home).0.is_empty());
}

#[test]
fn removing_a_project_keeps_its_branches_and_data_until_asked() {
    let project = Project::new("remove");
    project.run(1, "a.txt", "one\nchanged\n");
    let name = project.name.clone();
    assert!(
        delete_project_data(&project.window, &name).is_err(),
        "not removed yet"
    );
    write(&project.copy.path(), "half.txt", "unfinished\n");
    let head = load_runs(&project.home, &name).unwrap()[&1]
        .stack
        .head
        .clone();
    let shown = project_view(&project.window, &name).unwrap().waiting;
    assert_eq!(shown.len(), 1, "{shown:?}");
    assert!(shown[0].starts_with("Run 1: "), "{shown:?}");
    let removed = remove_project(&project.window, &name).unwrap();
    // The waiting run's commits outlive the project.
    let kept = removed["keptRuns"][0].as_str().unwrap();
    assert!(kept.contains("/runs/1/removed"), "{kept}");
    assert_eq!(project.repo.git(&["rev-parse", kept]), head);
    assert!(removed["keptBytes"].as_u64().unwrap() > 0);
    assert!(removed["saved"].as_str().unwrap().starts_with("refs/xsi/"));
    assert!(load_projects(&project.home).0.is_empty());
    assert!(!project.copy.path().exists());
    assert_eq!(worktrees(&project.repo.dir).len(), 1);
    assert!(!project.repo.git(&["branch", "--list", "XSI"]).is_empty());
    assert!(!project.repo.git(&["for-each-ref", "refs/xsi/"]).is_empty());
    // Added again, it does not take the removed project's folder.
    let again = add(&project.home, &project.repo.dir).unwrap().name.unwrap();
    assert_ne!(again, name);
    delete_project_data(&project.window, &name).unwrap();
    assert!(!project.home.join("projects").join(&name).exists());
    // `C:` is a drive only on Windows, so the last two are the ones every
    // system sees as one plain folder name: no project is ever named so.
    for outside in [
        "", "..", "C:", "a/b", "/", "...", " ", "x.", "x:y", "My App",
    ] {
        assert!(
            delete_project_data(&project.window, outside).is_err(),
            "{outside:?}"
        );
    }
    // Another spelling of a live project's folder deletes nothing.
    for suffix in [" ", ".", ".."] {
        let spelled = format!("{again}{suffix}");
        assert!(
            delete_project_data(&project.window, &spelled).is_err(),
            "{spelled:?}"
        );
    }
    let _ = delete_project_data(&project.window, &format!("{again}::$INDEX_ALLOCATION"));
    assert!(plan2code_xsi_lib::settings::project_file(&project.home, &again).exists());
}

#[test]
fn a_plan2code_loops_mark_holds_the_turn_and_its_end_lets_it_start() {
    use plan2code_app_lib::loop_mark::{LoopMark, MarkKind};
    let project = Project::new("loop mark");
    let scheduler = project.window.scheduler.clone().unwrap();
    let console = folder("loop mark console");
    let (projects, _) = load_projects(&project.home);
    // Without a console home to watch, nothing is held (XSI's own loops leave no mark).
    let mark = LoopMark::take_in(&console, &project.repo.dir, MarkKind::Implementation).unwrap();
    assert!(scheduler.loop_held(&projects).is_empty());
    scheduler.watch_loop_marks(console.clone());
    assert!(scheduler.loop_held(&projects).contains(&project.name));

    // Run now joins the line and waits there, with the reason.
    let pressed = run_now(&project.window, &project.name, false).unwrap();
    assert_eq!(pressed["result"], "inLine", "{pressed}");
    let held = views::overview(&project.window).unwrap();
    assert_eq!(
        held["projects"][0]["why"],
        serde_json::json!(["A Plan2Code loop is running on this project."]),
        "{held}"
    );

    // The loop ends: the turn is next to start, with nothing holding it.
    drop(mark);
    assert!(scheduler.loop_held(&projects).is_empty());
    let free = views::overview(&project.window).unwrap();
    assert_eq!(free["projects"][0]["why"], serde_json::json!([]), "{free}");
    assert_eq!(free["projects"][0]["place"], 1);
    assert!(take_back(&project.window, &project.name).unwrap());
}

#[test]
fn a_loop_in_a_worktree_of_the_project_holds_it_too() {
    use plan2code_app_lib::loop_mark::{LoopMark, MarkKind};
    let project = Project::new("loop worktree");
    let scheduler = project.window.scheduler.clone().unwrap();
    let console = folder("loop worktree console");
    scheduler.watch_loop_marks(console.clone());
    let tree = folder("loop worktree tree").join("tree");
    git(
        &project.repo.dir,
        &["worktree", "add", "-q", tree.to_str().unwrap()],
    );
    let (projects, _) = load_projects(&project.home);
    let mark = LoopMark::take_in(&console, &tree, MarkKind::Review).unwrap();
    assert!(scheduler.loop_held(&projects).contains(&project.name));
    drop(mark);
    assert!(scheduler.loop_held(&projects).is_empty());
    // A loop on another repository holds nothing here.
    let other = Repo::new("loop worktree other");
    let _elsewhere = LoopMark::take_in(&console, &other.dir, MarkKind::Review).unwrap();
    assert!(scheduler.loop_held(&projects).is_empty());
}

#[test]
fn the_door_tells_the_app_which_step_a_run_of_the_project_is_on() {
    use plan2code_xsi_lib::line::{Settings, World};
    use std::collections::{BTreeMap, BTreeSet};
    use std::io::{Read, Write};
    let project = Project::new("busy door");
    let scheduler = project.window.scheduler.clone().unwrap();
    plan2code_xsi_lib::scheduler::answer_busy(&scheduler);
    let (projects, _) = load_projects(&project.home);
    // The places are learned on a look.
    assert!(scheduler.loop_held(&projects).is_empty());
    let door = Arc::clone(&scheduler.shared.door);
    let folder = std::fs::canonicalize(&project.repo.dir).unwrap();
    let ask = |body: serde_json::Value| -> serde_json::Value {
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", door.port())).unwrap();
        let body = body.to_string();
        write!(
            stream,
            "POST /busy HTTP/1.1\r\nHost: 127.0.0.1\r\nx-xsi-key: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            door.key(),
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        serde_json::from_str(answer.split_once("\r\n\r\n").unwrap().1).unwrap()
    };
    let at = serde_json::json!({ "folder": folder });
    assert_eq!(ask(at.clone())["busy"], false, "no run is going");

    // A Run now press that starts: the run is going, first with no step.
    assert_eq!(
        run_now(&project.window, &project.name, false).unwrap()["result"],
        "inLine"
    );
    let app = load_app(&project.home).unwrap();
    let decision = scheduler
        .shared
        .line
        .next(
            Settings {
                app: &app,
                projects: &projects,
            },
            World {
                usage: &BTreeMap::new(),
                waiting_runs: &BTreeMap::new(),
                held_projects: &BTreeSet::new(),
                window_projects: &BTreeSet::new(),
            },
        )
        .unwrap();
    assert_eq!(decision.start.len(), 1);
    assert_eq!(
        ask(at.clone()),
        serde_json::json!({"ok": true, "busy": true, "step": "starting"})
    );
    scheduler
        .shared
        .line
        .set_step(&project.name, 1, "build")
        .unwrap();
    assert_eq!(ask(at.clone())["step"], "build");
    // A worktree of the project is found through git's common folder.
    let common = plan2code_app_lib::loop_mark::common_dir(&project.repo.dir).unwrap();
    assert_eq!(
        ask(serde_json::json!({ "folder": "/somewhere/else", "commonDir": common }))["busy"],
        true
    );
    assert_eq!(
        ask(serde_json::json!({ "folder": "/somewhere/else" }))["busy"],
        false
    );
    scheduler.shared.line.run_ended(&project.name).unwrap();
    assert_eq!(ask(at)["busy"], false, "the run ended");
}

#[test]
fn a_project_whose_folder_was_not_ready_is_matched_once_it_is() {
    use plan2code_app_lib::loop_mark::{LoopMark, MarkKind};
    use std::collections::BTreeMap;
    let project = Project::new("loop place later");
    let scheduler = project.window.scheduler.clone().unwrap();
    let console = folder("loop place later console");
    scheduler.watch_loop_marks(console.clone());
    // A project whose folder is not a repository yet at the first look.
    let later = folder("loop place later repo");
    let mut projects = BTreeMap::new();
    projects.insert(
        "later".to_string(),
        ProjectSettings {
            folder: later.clone(),
            ..ProjectSettings::default()
        },
    );
    assert!(scheduler.loop_held(&projects).is_empty());
    // Now a repository, and the loop runs in a worktree of it: only git's
    // common folder, asked again on this look, can tie the mark to `later`.
    git(&later, &["init", "-q"]);
    write(&later, "start.txt", "start\n");
    commit_all(&later, "start");
    let tree = folder("loop place later tree").join("tree");
    git(&later, &["worktree", "add", "-q", tree.to_str().unwrap()]);
    let _mark = LoopMark::take_in(&console, &tree, MarkKind::Implementation).unwrap();
    assert!(
        scheduler.loop_held(&projects).contains("later"),
        "the place is asked again once git can answer"
    );
}

#[test]
fn a_damaged_project_file_is_named_until_it_is_dealt_with() {
    let project = Project::new("damaged project");
    let file = project_file(&project.home, &project.name);
    std::fs::write(&file, "{ nope").unwrap();
    // The first reader moves it aside; every later one still hears of it.
    let _ = load_projects(&project.home);
    for _ in 0..2 {
        let problems = state_view(&project.window).problems;
        assert!(
            problems.iter().any(|p| p.contains("is damaged")),
            "{problems:?}"
        );
    }
    // The way out it names when the file cannot be repaired.
    for entry in std::fs::read_dir(file.parent().unwrap()).unwrap().flatten() {
        if entry.file_name().to_string_lossy().contains(".broken-") {
            std::fs::remove_file(entry.path()).unwrap();
        }
    }
    std::fs::remove_dir_all(project.copy.path()).unwrap();
    assert!(state_view(&project.window).problems.is_empty());
    let added = add(&project.home, &project.repo.dir).unwrap();
    let name = added.name.expect("added again");
    let settings = load_projects(&project.home).0[&name].clone();
    let app = load_app(&project.home).unwrap();
    make_copy(&CopyOf::new(&project.home, &app, &name, &settings)).unwrap();
}

#[test]
fn a_renamed_project_folder_is_named_in_plain_words() {
    let project = Project::new("renamed folder");
    let new = project.repo.dir.with_extension("renamed");
    std::fs::rename(&project.repo.dir, &new).unwrap();
    let why = remove_project(&project.window, &project.name).unwrap_err();
    assert!(why.contains("is not there"), "{why}");
    let name = add(&project.home, &new).unwrap().name.expect("added");
    let settings = load_projects(&project.home).0[&name].clone();
    let app = load_app(&project.home).unwrap();
    let copy = CopyOf::new(&project.home, &app, &name, &settings);
    let why = make_copy(&copy).unwrap_err();
    assert!(why.contains("An older copy of XSI's"), "{why}");
    // Following the words works, for the new project and the old one.
    std::fs::remove_dir_all(project.copy.path()).unwrap();
    make_copy(&copy).unwrap();
    remove_project(&project.window, &project.name).unwrap();
}

#[test]
fn a_project_cloned_again_can_be_removed_with_a_waiting_run() {
    let project = Project::new("cloned again");
    project.run(1, "a.txt", "one\nchanged\n");
    let name = project.name.clone();
    // Another repository at the same place knows none of the run's commits.
    std::fs::remove_dir_all(project.repo.dir.join(".git")).unwrap();
    git(&project.repo.dir, &["init", "-q", "-b", "main"]);
    git(&project.repo.dir, &["add", "-A"]);
    git(&project.repo.dir, &["commit", "-q", "-m", "Again"]);
    // Its page opens and says why the changes are missing.
    assert_eq!(
        views::judge(&project.window, &name, 1).unwrap()["canReject"],
        true
    );
    let why = views::changes(&project.window, &name, 1).unwrap_err();
    assert!(why.contains("You can still reject the run"), "{why}");
    remove_project(&project.window, &name).unwrap_err();
    assert!(project.copy.path().join("README.md").is_file());
    std::fs::remove_dir_all(project.copy.path()).unwrap();
    let removed = remove_project(&project.window, &name).unwrap();
    assert_eq!(removed["lostRuns"][0], 1);
    assert_eq!(removed["keptRuns"].as_array().unwrap().len(), 0);
    assert!(load_projects(&project.home).0.is_empty());
}

/* ------------------------------------------------------- the Run going view */

/// Start a run of the project on the line, as a Run now press that starts
/// does, with its run number and step written.
fn start_on_line(project: &Project, number: u32, step: &str) -> Arc<LineBook> {
    use plan2code_xsi_lib::line::{Settings, World};
    use std::collections::{BTreeMap, BTreeSet};
    let scheduler = project.window.scheduler.clone().unwrap();
    let line = Arc::clone(&scheduler.shared.line);
    let (projects, _) = load_projects(&project.home);
    let app = load_app(&project.home).unwrap();
    assert_eq!(
        run_now(&project.window, &project.name, false).unwrap()["result"],
        "inLine"
    );
    let decision = line
        .next(
            Settings {
                app: &app,
                projects: &projects,
            },
            World {
                usage: &BTreeMap::new(),
                waiting_runs: &BTreeMap::new(),
                held_projects: &BTreeSet::new(),
                window_projects: &BTreeSet::new(),
            },
        )
        .unwrap();
    assert_eq!(decision.start.len(), 1);
    line.set_step(&project.name, number, step).unwrap();
    line
}

/// A run record of the project, saved, at `step` with `done` finished.
fn going_record(project: &Project, number: u32, step: Step, done: &[Step]) -> RunRecord {
    let now = Utc::now();
    let mut record = RunRecord {
        number,
        project: project.name.clone(),
        settings: project.settings.clone(),
        idea: Some("Share notes".into()),
        started: Some(now - chrono::Duration::seconds(300)),
        ..RunRecord::default()
    };
    let mut at = now - chrono::Duration::seconds(240);
    for s in done.iter().chain([&step]) {
        record.tries.insert(s.word().into(), 1);
        record.steps.push(StepTry {
            step: Some(*s),
            started: Some(at),
            ended: (s != &step).then(|| at + chrono::Duration::seconds(30)),
            ..StepTry::default()
        });
        at += chrono::Duration::seconds(30);
    }
    record.step = Some(step);
    record.done = done.to_vec();
    record.save(&project.home).unwrap();
    record
}

fn row<'a>(view: &'a serde_json::Value, word: &str) -> &'a serde_json::Value {
    view["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["word"] == word)
        .unwrap_or_else(|| panic!("no {word} row in {view}"))
}

#[test]
fn run_view_gives_the_numbers_of_a_run_going() {
    let project = Project::new("run view going");
    assert!(
        views::run_view(&project.window, &project.name)
            .unwrap()
            .is_null(),
        "a project that never had a run"
    );
    going_record(&project, 1, Step::Pathfinder, &[Step::Idea]);
    start_on_line(&project, 1, "pathfinder");
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["stepNumber"], 3);
    assert_eq!(view["stepTotal"], 8);
    assert_eq!(view["summaryLine"], "Step 3 of 8 · Pathfinder");
    assert_eq!(view["phaseTotal"], 0);
    assert_eq!(view["bar"], 2.0 / 8.0);
    assert!(view["held"].is_null() && view["ended"].is_null());
    for key in ["usedSecs", "limitSecs"] {
        assert!(view.get(key).is_some(), "{key}");
    }
    // The keys only the old page read are gone.
    for key in ["tries", "waiting", "waitingWords"] {
        assert!(view.get(key).is_none(), "{key}");
    }
    let steps = view["steps"].as_array().unwrap();
    assert_eq!(steps[0]["word"], "setup");
    assert_eq!(steps[0]["label"], "Setting up");
    assert_eq!(steps[0]["state"], "done");
    assert_eq!(steps[0]["secs"], 60);
    let idea = row(&view, "idea");
    assert_eq!(idea["state"], "done");
    assert_eq!(idea["secs"], 30);
    assert_eq!(idea["tries"], 1);
    assert_eq!(
        idea["about"],
        "Chooses one improvement that serves your goals."
    );
    assert_eq!(idea["numbered"], true);
    assert!(idea["why"].is_null());
    let going = row(&view, "pathfinder");
    assert_eq!(going["state"], "current");
    assert!(going["secs"].as_u64().unwrap() >= 210, "{going}");
    assert_eq!(row(&view, "plan")["state"], "todo");
    assert!(
        !steps.iter().any(|s| s["word"] == "marks"),
        "Marks shows only once it happened"
    );

    // The Overview row carries the same summary and bar.
    let overview = views::overview(&project.window).unwrap();
    let listed = &overview["projects"][0];
    assert_eq!(listed["summaryLine"], "Step 3 of 8 · Pathfinder");
    assert_eq!(listed["bar"], 2.0 / 8.0);
    assert_eq!(listed["step"], "Pathfinder");
}

#[test]
fn the_bar_never_drops_when_a_phase_is_added_mid_build() {
    let project = Project::new("run view bar");
    let mut record = going_record(
        &project,
        1,
        Step::Build,
        &[Step::Idea, Step::Pathfinder, Step::Plan, Step::Document],
    );
    let spec = project.copy.path().join("specs").join("share");
    for n in 1..=4 {
        write(&spec, &format!("phase-{n}.md"), "# Phase\n");
    }
    record.feature = Some("share".into());
    record.build.planned = vec![1, 2, 3, 4];
    record.build.phases = vec![Default::default(), Default::default()];
    // The run raised the bar as the second phase was recorded.
    let raised = record.bar_value("build", 4);
    record.raise_bar(raised);
    record.save(&project.home).unwrap();
    start_on_line(&project, 1, "build");
    let first = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(first["summaryLine"], "Step 6 of 8 · Build, phase 3 of 4");
    assert_eq!(first["phasesDone"], 2);
    assert_eq!(first["phaseTotal"], 4);
    // An agent adds a phase while building.
    write(&spec, "phase-5.md", "# Phase\n");
    let second = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(second["summaryLine"], "Step 6 of 8 · Build, phase 3 of 5");
    assert!(
        second["bar"].as_f64().unwrap() >= first["bar"].as_f64().unwrap(),
        "{} then {}",
        first["bar"],
        second["bar"]
    );
    let overview = views::overview(&project.window).unwrap();
    assert_eq!(
        overview["projects"][0]["summaryLine"],
        second["summaryLine"]
    );
}

#[test]
fn a_held_run_says_why_for_each_kind() {
    let project = Project::new("run view held");
    going_record(&project, 1, Step::Plan, &[Step::Idea, Step::Pathfinder]);
    let line = start_on_line(&project, 1, "plan");

    // Stopped: the person pressed Stop and the run waits for their answer.
    line.note_stop(&project.name, None).unwrap();
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["held"]["kind"], "stopped");
    assert_eq!(view["held"]["canDo"], "answer");
    assert_eq!(row(&view, "plan")["state"], "paused");
    line.wait_to_carry_on(&project.name, None, true).unwrap();
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["held"]["kind"], "stopped");
    assert_eq!(view["held"]["words"], "You stopped this run.");
    assert_eq!(view["held"]["canDo"], "answer");

    // Waiting: it gave up its place and carries on by itself.
    line.carry_on(&project.name).unwrap();
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["held"]["kind"], "waiting");
    assert!(view["held"]["canDo"].is_null());
    assert!(
        view["held"]["words"].as_str().unwrap().starts_with("It "),
        "{view}"
    );

    // At the agent's usage limit.
    line.limit_reached(
        "claude",
        Some(Utc::now() + chrono::Duration::hours(2)),
        "Limit reached.",
    )
    .unwrap();
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["held"]["kind"], "limit");
    let words = view["held"]["words"].as_str().unwrap();
    assert!(
        words.contains("usage limit") && words.contains("Limit reached."),
        "{words}"
    );
    assert!(view["held"]["canDo"].is_null());
    assert_eq!(row(&view, "plan")["state"], "paused");
}

#[test]
fn the_last_ended_run_shows_for_each_ending() {
    let project = Project::new("run view ended");
    // A finished run waiting to be judged.
    project.run(1, "a.txt", "one\nchanged\n");
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["ended"]["kind"], "finished");
    assert_eq!(view["ended"]["button"], "judge");
    assert_eq!(view["ended"]["quiet"], false);
    assert_eq!(view["ended"]["words"], "Finished: Every step finished.");
    assert_eq!(view["bar"], 1.0);
    assert!(view["held"].is_null());

    let mut number = 1;
    for kind in EndKind::ALL.into_iter().filter(|k| *k != EndKind::Finished) {
        number += 1;
        let mut record = going_record(&project, number, Step::Pathfinder, &[Step::Idea]);
        record.ending = Some(Ending {
            kind,
            reason: "It went wrong here. More detail follows.".into(),
            step: Some(Step::Pathfinder),
        });
        record.ended = Some(Utc::now());
        record.save(&project.home).unwrap();
        let view = views::run_view(&project.window, &project.name).unwrap();
        assert_eq!(view["run"], number, "{kind:?}");
        let ended = &view["ended"];
        assert_eq!(
            ended["words"],
            format!("{}: It went wrong here. More detail follows.", kind.words())
        );
        let broke = matches!(
            kind,
            EndKind::CouldNotStart | EndKind::BrokePartway | EndKind::CutOff
        );
        if broke {
            assert_eq!(ended["button"], "why", "{kind:?}");
        } else {
            assert!(ended["button"].is_null(), "{kind:?}");
        }
        assert_eq!(ended["quiet"], !broke, "{kind:?}");
        assert_eq!(row(&view, "setup")["state"], "done");
        assert_eq!(row(&view, "idea")["state"], "done");
        let at = row(&view, "pathfinder");
        if broke {
            assert_eq!(at["state"], "broke", "{kind:?}");
            assert_eq!(at["why"], "It went wrong here.");
        } else {
            assert_eq!(at["state"], "notReached", "{kind:?}");
            assert!(at["why"].is_null());
        }
        for later in ["plan", "document", "build", "checks", "finalize"] {
            assert_eq!(row(&view, later)["state"], "notReached", "{kind:?} {later}");
        }
        assert!(view["held"].is_null());
        assert_eq!(view["summaryLine"], "Step 3 of 8 · Pathfinder");
    }

    // A run that could not start breaks at setting up.
    number += 1;
    let record = RunRecord {
        number,
        project: project.name.clone(),
        settings: project.settings.clone(),
        started: Some(Utc::now()),
        ended: Some(Utc::now()),
        ending: Some(Ending {
            kind: EndKind::CouldNotStart,
            reason: "The setup command failed.".into(),
            step: None,
        }),
        ..RunRecord::default()
    };
    record.save(&project.home).unwrap();
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(row(&view, "setup")["state"], "broke");
    assert_eq!(row(&view, "setup")["why"], "The setup command failed.");
    assert_eq!(row(&view, "idea")["state"], "notReached");

    // A run.json saved before the bar was kept still reads.
    let file = record.file(&project.home);
    let mut old: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert!(old.as_object_mut().unwrap().remove("barHigh").is_some());
    std::fs::write(&file, old.to_string()).unwrap();
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["run"], number);
    assert_eq!(view["bar"], 0.0);

    // A new run going is shown in its place.
    going_record(&project, number + 1, Step::Idea, &[]);
    start_on_line(&project, number + 1, "idea");
    let view = views::run_view(&project.window, &project.name).unwrap();
    assert_eq!(view["run"], number + 1);
    assert!(view["ended"].is_null());
}
