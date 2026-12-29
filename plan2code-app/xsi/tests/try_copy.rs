//! The throwaway copy a person tries a waiting run in (Phase 6 of the tweaks):
//! made at the run's head with earlier waiting runs in it, set up, opened,
//! removed when the run is judged, and cleared on start.

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use chrono::Utc;
use git_fixture::{commit_all, folder, git, write, Repo};
use plan2code_xsi_lib::actions::{self, put_back, reject_run, ApproveAsk};
use plan2code_xsi_lib::approve::Release;
use plan2code_xsi_lib::clock::{Clock, SystemClock};
use plan2code_xsi_lib::commands::{add, cancel_try, open_try, remove_try, try_run, Window};
use plan2code_xsi_lib::door::Door;
use plan2code_xsi_lib::line::LineBook;
use plan2code_xsi_lib::project_copy::{make_copy, worktrees, CopyOf};
use plan2code_xsi_lib::rebuild::{join_stack, load_runs, save_run, Place};
use plan2code_xsi_lib::reject::{self, RejectReason};
use plan2code_xsi_lib::repair::RunCommits;
use plan2code_xsi_lib::run::record::{RunRecord, RunSummary};
use plan2code_xsi_lib::scheduler::{RealAgents, Scheduler, Shared};
use plan2code_xsi_lib::settings::{load_app, load_projects, save_project, ProjectSettings};
use plan2code_xsi_lib::try_copy::{self, TryState};
use serde_json::Value;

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
    opened: Mutex<Vec<PathBuf>>,
}

impl Project {
    /// A project with a private `.env` and two waiting runs: run 1 adds
    /// `one.txt`, run 2 on top of it adds `two.txt`.
    fn new(tag: &str) -> Project {
        let home = folder(&format!("{tag} home"));
        let repo = Repo::new(tag);
        repo.write("a.txt", "one\ntwo\n");
        repo.write(".gitignore", ".env\n");
        commit_all(&repo.dir, "The project");
        repo.write(".env", "SECRET=1\n");
        let name = add(&home, &repo.dir).unwrap().name.unwrap();
        let mut settings = load_projects(&home).0[&name].clone();
        settings.agent = "claude".into();
        settings.private_files = vec![".env".into()];
        settings.setup_none_needed = true;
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
        let project = Project {
            window,
            home,
            repo,
            name,
            copy,
            opened: Mutex::new(Vec::new()),
        };
        project.run(1, "one.txt");
        project.run(2, "two.txt");
        project
    }

    fn run(&self, number: u32, file: &str) {
        let path = self.copy.path();
        let base = git(&path, &["rev-parse", "HEAD"]);
        write(&path, file, &format!("run {number}\n"));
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
            settings: self.settings(),
            idea: Some(format!("Idea {number}")),
            summary: Some(RunSummary {
                summary: format!("What run {number} did."),
                ..RunSummary::default()
            }),
            ..RunRecord::default()
        };
        record.save(&self.home).unwrap();
    }

    fn settings(&self) -> ProjectSettings {
        load_projects(&self.home).0[&self.name].clone()
    }

    fn set(&self, change: impl FnOnce(&mut ProjectSettings)) {
        let mut settings = self.settings();
        change(&mut settings);
        save_project(&self.home, &self.name, &settings).unwrap();
    }

    fn try_run(&self, run: u32) -> Result<Value, String> {
        let open = |path: &Path| {
            self.opened.lock().unwrap().push(path.to_path_buf());
            Ok(())
        };
        try_run(&self.window, &self.name, run, &open, &|| {})
    }

    fn folder(&self, run: u32) -> PathBuf {
        let copies = load_app(&self.home).unwrap().copies_folder(&self.home);
        try_copy::try_folder(&copies, &self.name, run)
    }

    fn record(&self, run: u32) -> Option<try_copy::TryRecord> {
        try_copy::load(&self.home, &self.name, run).unwrap()
    }

    fn head(&self, run: u32) -> String {
        load_runs(&self.home, &self.name).unwrap()[&run]
            .stack
            .head
            .clone()
    }

    fn branches(&self) -> String {
        self.repo.git(&["branch", "--list"])
    }
}

#[test]
fn the_copy_is_made_at_the_runs_head_with_earlier_runs_and_private_files() {
    let p = Project::new("try made");
    let branches = p.branches();
    let lasting = (
        git(&p.copy.path(), &["rev-parse", "HEAD"]),
        git(&p.copy.path(), &["status", "--porcelain"]),
    );
    let trees = worktrees(&p.repo.dir).len();

    let view = p.try_run(2).unwrap();
    assert_eq!(view["state"], "ready");
    assert_eq!(view["includes"], serde_json::json!([1]));
    let path = p.folder(2);
    assert_eq!(view["path"], path.display().to_string());
    assert_eq!(git(&path, &["rev-parse", "HEAD"]), p.head(2));
    for file in ["one.txt", "two.txt", ".env"] {
        assert!(path.join(file).is_file(), "{file}");
    }
    assert_eq!(*p.opened.lock().unwrap(), std::slice::from_ref(&path));
    // Never a branch in the person's project, never the lasting copy.
    assert_eq!(p.branches(), branches);
    assert_eq!(worktrees(&p.repo.dir).len(), trees + 1);
    assert_eq!(
        (
            git(&p.copy.path(), &["rev-parse", "HEAD"]),
            git(&p.copy.path(), &["status", "--porcelain"]),
        ),
        lasting
    );

    // A second press only opens it.
    write(&path, "marker.txt", "mine\n");
    assert_eq!(p.try_run(2).unwrap()["state"], "ready");
    assert!(path.join("marker.txt").is_file());
    assert_eq!(p.opened.lock().unwrap().len(), 2);
    open_try(&p.window, &p.name, 2, &|_| Ok(())).unwrap();

    // Remove copy, twice.
    assert_eq!(remove_try(&p.window, &p.name, 2).unwrap(), Value::Null);
    assert!(!path.exists() && p.record(2).is_none());
    assert_eq!(worktrees(&p.repo.dir).len(), trees);
    assert_eq!(remove_try(&p.window, &p.name, 2).unwrap(), Value::Null);
}

#[test]
fn setup_passes_fails_or_is_stopped() {
    let p = Project::new("try setup");
    p.set(|s| {
        s.setup_none_needed = false;
        s.setup_command = "echo set up".into();
    });
    assert_eq!(p.try_run(1).unwrap()["state"], "ready");
    remove_try(&p.window, &p.name, 1).unwrap();

    let failing = if cfg!(windows) {
        "echo broken && exit 3"
    } else {
        "echo broken; exit 3"
    };
    p.set(|s| s.setup_command = failing.into());
    let view = p.try_run(1).unwrap();
    assert_eq!(view["state"], "setupFailed");
    assert_eq!(view["setupCommand"], failing);
    assert!(p.folder(1).is_dir());
    assert_eq!(
        p.opened.lock().unwrap().len(),
        2,
        "a failed setup still opens"
    );
    remove_try(&p.window, &p.name, 1).unwrap();

    let slow = if cfg!(windows) {
        "ping -n 30 127.0.0.1 >nul"
    } else {
        "sleep 30"
    };
    p.set(|s| s.setup_command = slow.into());
    let answer = thread::scope(|scope| {
        let going = scope.spawn(|| p.try_run(1));
        while p.record(1).is_none_or(|r| r.state != TryState::SettingUp) {
            thread::sleep(Duration::from_millis(50));
        }
        // A second press while it sets up starts nothing new.
        assert_eq!(p.try_run(1).unwrap()["state"], "settingUp");
        cancel_try(&p.window, &p.name, 1).unwrap();
        going.join().unwrap()
    });
    assert_eq!(answer.unwrap(), Value::Null);
    assert!(!p.folder(1).exists());
    assert!(p.record(1).is_none());
}

#[test]
fn cancel_with_no_setup_going_removes_a_copy_left_setting_up() {
    let p = Project::new("try cancel idle");
    try_copy::make(&p.home, &p.name, &p.settings(), 1).unwrap();
    assert!(p.folder(1).is_dir());
    assert_eq!(cancel_try(&p.window, &p.name, 1).unwrap(), Value::Null);
    assert!(!p.folder(1).exists());
    assert!(p.record(1).is_none());
}

#[test]
fn the_copy_goes_when_the_run_is_approved_or_rejected() {
    let p = Project::new("try judged");
    p.try_run(1).unwrap();
    p.try_run(2).unwrap();

    reject_run(&p.window, &p.name, 2, "not-now").unwrap();
    assert!(!p.folder(2).exists());
    assert!(p.record(2).is_none());

    let ask = ApproveAsk {
        runs: vec![1],
        branch: String::new(),
        version: None,
        release: Some(Release {
            version: None,
            heading: String::new(),
            bullets: vec![],
            fills: vec![],
        }),
    };
    let approved = actions::approve_runs(&p.window, &p.name, ask).unwrap();
    assert_eq!(approved["ok"], true, "{approved}");
    assert!(!p.folder(1).exists());
    assert!(p.record(1).is_none());
}

#[test]
fn a_run_put_back_gets_a_fresh_copy() {
    let p = Project::new("try put back");
    p.try_run(2).unwrap();
    reject_run(&p.window, &p.name, 2, "not-now").unwrap();
    // A record left behind, as by a removal that failed.
    let stale = try_copy::TryRecord {
        path: p.folder(2),
        head: "old".into(),
        state: TryState::CannotRemove,
        setup_command: String::new(),
        includes: vec![],
        started: Utc::now(),
    };
    try_copy::save(&p.home, &p.name, 2, &stale).unwrap();
    put_back(&p.window, &p.name, 2).unwrap();
    assert!(p.record(2).is_none());

    // Back on the stack at a new head, as a rebuild would put it.
    let path = p.copy.path();
    write(&path, "two.txt", "run 2, moved\n");
    let moved = commit_all(&path, "Run 2, moved");
    let mut runs = load_runs(&p.home, &p.name).unwrap();
    let run = runs.get_mut(&2).unwrap();
    run.stack.place = Place::OnStack;
    run.stack.head = moved.clone();
    save_run(&p.home, &p.name, 2, run).unwrap();
    let view = p.try_run(2).unwrap();
    assert_eq!(view["head"], moved);
    assert_eq!(git(&p.folder(2), &["rev-parse", "HEAD"]), moved);
}

#[test]
fn the_sweep_on_start_clears_what_was_left() {
    let p = Project::new("try sweep");
    p.try_run(1).unwrap();
    // Rejected underneath the window: the copy is left.
    reject::reject(&p.home, &p.copy, 1, RejectReason::NotNow, Utc::now()).unwrap();
    // Caught mid-setup.
    try_copy::make(&p.home, &p.name, &p.settings(), 2).unwrap();
    let copies = load_app(&p.home).unwrap().copies_folder(&p.home);
    let stranger = copies.join(".try").join("someone-else");
    std::fs::create_dir_all(&stranger).unwrap();
    let orphan = p.folder(9);
    std::fs::create_dir_all(&orphan).unwrap();
    // A run folder whose run.json is damaged hides neither itself nor the rest.
    p.run(3, "three.txt");
    try_copy::make(&p.home, &p.name, &p.settings(), 3).unwrap();
    let broken = plan2code_xsi_lib::rebuild::run_file(&p.home, &p.name, 3);
    std::fs::write(&broken, "{ not json").unwrap();

    let lines = try_copy::sweep(&p.home);
    assert_eq!(lines.len(), 4, "{lines:?}");
    assert!(!p.folder(3).exists() && p.record(3).is_none());
    assert!(!p.folder(1).exists() && p.record(1).is_none());
    assert_eq!(p.record(2).unwrap().state, TryState::SetupFailed);
    assert!(p.folder(2).is_dir());
    assert!(stranger.is_dir(), "an unknown folder is left alone");
    assert!(!orphan.exists());
}

#[test]
fn a_run_that_does_not_wait_or_a_project_that_is_gone_changes_nothing() {
    let p = Project::new("try refused");
    reject_run(&p.window, &p.name, 2, "not-now").unwrap();
    let open = |_: &Path| Ok(());
    for run in [2, 7] {
        let words = format!("Run {run} is not waiting to be judged, so there is nothing to try.");
        assert_eq!(
            try_run(&p.window, &p.name, run, &open, &|| {}),
            Err(words.clone())
        );
        assert_eq!(cancel_try(&p.window, &p.name, run), Err(words.clone()));
        assert_eq!(remove_try(&p.window, &p.name, run), Err(words));
        assert_eq!(
            open_try(&p.window, &p.name, run, &open),
            Err(format!("There is no copy of run {run} to open."))
        );
    }
    let gone = "That project is not in XSI any more.".to_string();
    assert_eq!(
        try_run(&p.window, "nope", 1, &open, &|| {}),
        Err(gone.clone())
    );
    assert_eq!(cancel_try(&p.window, "nope", 1), Err(gone.clone()));
    assert_eq!(remove_try(&p.window, "nope", 1), Err(gone.clone()));
    assert_eq!(open_try(&p.window, "nope", 1, &open), Err(gone));
    let copies = load_app(&p.home).unwrap().copies_folder(&p.home);
    assert!(!copies.join(".try").exists());
}
