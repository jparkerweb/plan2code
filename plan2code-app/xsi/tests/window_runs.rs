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
use plan2code_xsi_lib::run::ending::EndKind;
use plan2code_xsi_lib::run::idea::{save_leftovers, Leftover, Leftovers};
use plan2code_xsi_lib::run::record::{Ending, RunRecord, RunSummary};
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
        let path = self.copy.path();
        let base = git(&path, &["rev-parse", "HEAD"]);
        write(&path, file, text);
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
            summary: Some(RunSummary {
                summary: format!("What run {number} did."),
                ..RunSummary::default()
            }),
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
