//! Approve and Reject, on throwaway git folders with the pretend agent
//! (Phase 10).

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{NaiveDate, Utc};
use git_fixture::{commit_all, folder, git, server, try_git, write, Repo};
use plan2code_app_lib::agents::{Agent, CustomAgent};
use plan2code_app_lib::models::StrengthRow;
use plan2code_xsi_lib::agent_entry::Unattended;
use plan2code_xsi_lib::agent_runner::{
    self, done_command, failed_command, AgentJob, Outcome, RunContext, RunningJob, Timing,
};
use plan2code_xsi_lib::approve::{
    approve, plan_approval, suggest_version, taken_versions, waiting_runs, ApprovalPlan, Approved,
    Approver, Bullet, Bump, Fill, Need, NotApproved, Release,
};
use plan2code_xsi_lib::door::{install_tool, Door};
use plan2code_xsi_lib::project_copy::{make_copy, worktrees, CopyOf};
use plan2code_xsi_lib::rebuild::{self, join_stack, load_runs, Builder, Place};
use plan2code_xsi_lib::reject::{newer_runs_touching, put_back, reject, RejectReason};
use plan2code_xsi_lib::repair::{RepairAgent, RunCommits};
use plan2code_xsi_lib::run::idea::{load_leftovers, save_leftovers, EndedWhy, Leftover};
use plan2code_xsi_lib::run::record::{NeedsVersion, RunRecord, RunSummary};
use plan2code_xsi_lib::run_log::{self, ChangeKind};
use plan2code_xsi_lib::send::{can_open_pull_request, pull_request_text, push, Tools};
use plan2code_xsi_lib::settings::{
    load_projects, project_file, save_project, ChangelogChoice, ProjectSettings,
};

/* ------------------------------------------------------------ the project */

const CHANGELOG: &str = "# Changelog\n\n## [1.0.0] - 2026-12-01\n\n- The start.\n";

struct Project {
    repo: Repo,
    home: PathBuf,
    copy: CopyOf,
    settings: ProjectSettings,
}

impl Project {
    fn new(tag: &str, files: &[(&str, &str)]) -> Project {
        let repo = Repo::new(tag);
        repo.write("a.txt", "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
        for (file, text) in files {
            repo.write(file, text);
        }
        repo.commit("The project");
        let home = folder(&format!("{tag} home"));
        let copy = CopyOf {
            name: "proj".into(),
            folder: repo.dir.clone(),
            main_branch: "main".into(),
            copies: folder(&format!("{tag} copies")),
        };
        make_copy(&copy).unwrap();
        let version_files = ["package.json", "version.json"]
            .iter()
            .filter(|f| repo.dir.join(f).is_file())
            .map(|f| f.to_string())
            .collect();
        let settings = ProjectSettings {
            folder: repo.dir.clone(),
            version_files,
            ..ProjectSettings::default()
        };
        save_project(&home, "proj", &settings).unwrap();
        Project {
            repo,
            home,
            copy,
            settings,
        }
    }

    /// With a changelog and the version in two files.
    fn versioned(tag: &str) -> Project {
        Project::new(
            tag,
            &[
                ("CHANGELOG.md", CHANGELOG),
                (
                    "package.json",
                    "{\n  \"name\": \"p\",\n  \"version\": \"1.0.0\"\n}\n",
                ),
                ("version.json", "{\n  \"version\": \"1.0.0\"\n}\n"),
                ("since.js", "export const since = 'next';\n"),
            ],
        )
    }

    /// A finished run, built in the copy on top of `XSI`.
    fn run(&self, number: u32, idea: &str, files: &[(&str, &str)]) {
        self.run_noting(number, idea, files, Vec::new());
    }

    fn run_noting(
        &self,
        number: u32,
        idea: &str,
        files: &[(&str, &str)],
        needs_version: Vec<NeedsVersion>,
    ) {
        let path = self.copy.path();
        let base = git(&path, &["rev-parse", "HEAD"]);
        for (file, text) in files {
            write(&path, file, text);
        }
        let head = commit_all(&path, &format!("Run {number}"));
        let commits = RunCommits {
            base,
            head,
            message: format!("{idea}\n\nWhat run {number} did."),
        };
        join_stack(&self.home, "proj", number, &commits).unwrap();
        let record = RunRecord {
            number,
            project: "proj".into(),
            settings: self.settings.clone(),
            idea: Some(idea.into()),
            summary: Some(RunSummary {
                summary: format!("What run {number} did."),
                changelog: vec![format!("Bullet of run {number}.")],
                ..RunSummary::default()
            }),
            needs_version,
            ..RunRecord::default()
        };
        record.save(&self.home).unwrap();
        run_log::note_run(&self.home, &record).unwrap();
    }

    fn approver<'a>(&'a self, agent: Option<&'a dyn RepairAgent>) -> Approver<'a> {
        Approver {
            home: &self.home,
            copy: &self.copy,
            project: &self.settings,
            agent,
            repair_limit: Duration::from_secs(60),
            run_going: false,
            today: today(),
        }
    }

    fn plan(&self, runs: &[u32]) -> ApprovalPlan {
        plan_approval(&self.home, &self.copy, &self.settings, runs).unwrap()
    }

    fn approve(&self, runs: &[u32], version: Option<&str>) -> Result<Approved, NotApproved> {
        approve(
            &self.approver(None),
            &self.plan(runs),
            &release(runs, version),
        )
    }

    fn rebuild(&self) -> rebuild::Rebuilt {
        rebuild::rebuild(&Builder {
            home: &self.home,
            copy: &self.copy,
            project: &self.settings,
            main: self.repo.git(&["rev-parse", "main"]),
            on_main: None,
            agent: None,
            repair_limit: Duration::from_secs(60),
        })
        .unwrap()
    }

    fn show(&self, at: &str, file: &str) -> String {
        self.repo.git(&["show", &format!("{at}:{file}")])
    }

    fn has_branch(&self, pattern: &str) -> bool {
        !self.repo.git(&["branch", "--list", pattern]).is_empty()
    }

    fn waiting(&self) -> Vec<u32> {
        waiting_runs(&self.home, "proj").unwrap()
    }

    fn stack(&self, number: u32) -> rebuild::Stack {
        load_runs(&self.home, "proj").unwrap()[&number]
            .stack
            .clone()
    }
}

fn today() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 12, 18).unwrap()
}

fn release(runs: &[u32], version: Option<&str>) -> Release {
    Release {
        version: version.map(str::to_string),
        heading: "## [{version}] - 2026-12-18".into(),
        bullets: runs
            .iter()
            .map(|run| Bullet {
                run: *run,
                section: String::new(),
                text: format!("Bullet of run {run}."),
            })
            .collect(),
        fills: Vec::new(),
    }
}

/* ------------------------------------------------------ the pretend agent */

static AGENT_LOCK: Mutex<()> = Mutex::new(());

fn fake_agent_path() -> PathBuf {
    static BUILD: Once = Once::new();
    BUILD.call_once(|| {
        let status = Command::new(env!("CARGO"))
            .args(["build", "-p", "fake-agent"])
            .status()
            .expect("run cargo");
        assert!(status.success(), "could not build the fake agent");
    });
    let exe = std::env::current_exe().unwrap();
    exe.parent()
        .and_then(|deps| deps.parent())
        .unwrap()
        .join(format!("fake-agent{}", std::env::consts::EXE_SUFFIX))
}

/// The fake agent through XSI's own agent runner: it writes one file and
/// says done.
struct Pretend {
    ctx: RunContext,
    run_dir: PathBuf,
    file: &'static str,
    text: String,
    prompts: Mutex<Vec<String>>,
}

impl Pretend {
    fn new(tag: &str, file: &'static str, text: &str) -> Pretend {
        let home = folder(&format!("{tag} agent home"));
        let door = Door::start().unwrap();
        let keys = door.open_run("approve");
        Pretend {
            ctx: RunContext {
                door,
                run: "approve".into(),
                keys,
                tool: install_tool(&home).unwrap(),
            },
            run_dir: home.join("run"),
            file,
            text: text.replace('\n', "\\n"),
            prompts: Mutex::new(Vec::new()),
        }
    }
}

fn wait_text(job: &RunningJob, text: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !job.screen().spaced_tail().contains(text) {
        assert!(Instant::now() < deadline, "never saw {text:?}");
        thread::sleep(Duration::from_millis(50));
    }
}

impl RepairAgent for Pretend {
    fn signals(&self) -> (String, String) {
        (done_command(&self.ctx.tool), failed_command(&self.ctx.tool))
    }

    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome {
        let _one = AGENT_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        self.prompts.lock().unwrap().push(prompt.to_string());
        let job = AgentJob {
            agent: Agent::Custom(CustomAgent {
                id: "fake".into(),
                name: "Fake agent".into(),
                command: fake_agent_path().to_string_lossy().into_owned(),
                args: vec!["{model}".into(), "{prompt}".into()],
                prompt: String::new(),
                bypass_args: vec![],
                model_args: vec!["--model".into(), "{model}".into()],
                models: vec![],
            }),
            strength: "thrifty".into(),
            effort: None,
            prompt: "approve".into(),
            folder: folder.to_path_buf(),
            read_only: false,
            extra_env: vec![],
            run_dir: self.run_dir.clone(),
            step: "approve".into(),
        };
        let mut rows = BTreeMap::new();
        rows.insert(
            "thrifty".to_string(),
            StrengthRow {
                model: "fake-model".into(),
                effort: None,
            },
        );
        let running =
            agent_runner::start_with(&job, &self.ctx, &Unattended::default(), &rows).unwrap();
        wait_text(&running, "FAKE-AGENT ready");
        let stop = running.stop_handle();
        let over = Arc::new(AtomicBool::new(false));
        let watch = Arc::clone(&over);
        let started = Instant::now();
        thread::spawn(move || {
            while !watch.load(Ordering::SeqCst) {
                if started.elapsed() >= limit {
                    stop.store(true, Ordering::SeqCst);
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
        });
        let send = |line: String| running.input(format!("{line}\r").as_bytes());
        send(format!("FILE {} {}", self.file, self.text));
        wait_text(&running, &format!("FILE written {}", self.file));
        send("SIGNAL done finished".into());
        let outcome = agent_runner::wait_for(&running, &Timing::default());
        over.store(true, Ordering::SeqCst);
        outcome
    }
}

/* ------------------------------------------------------------------ tests */

#[test]
fn one_run_is_approved_with_the_agents_version_while_a_run_is_going() {
    let p = Project::versioned("one");
    p.run_noting(
        12,
        "Export a theme",
        &[("b.txt", "bee\n")],
        vec![NeedsVersion {
            file: "since.js".into(),
            place: "the since note".into(),
            what: "the version".into(),
        }],
    );
    // A run is going: work of its own sits in the copy.
    write(&p.copy.path(), "half.txt", "half done\n");
    let main = p.repo.git(&["rev-parse", "main"]);
    let xsi = p.repo.git(&["rev-parse", "XSI"]);
    let trees = worktrees(&p.repo.dir);

    let plan = p.plan(&[12]);
    assert_eq!(plan.branch, "xsi-12-export-a-theme");
    assert_eq!(plan.needs, vec![]);
    let answer = r###"{"change":"minor","breaks":false,"why":"It adds a thing.","heading":"## [{version}] - 2026-12-18","bullets":[{"run":12,"section":"","text":"Themes can be exported."}],"fills":[{"file":"since.js","find":"'next'","replace":"'{version}'"}]}"###;
    let agent = Pretend::new("one", "specs/_xsi/release.json", answer);
    let suggestion =
        suggest_version(&p.home, &p.copy, &p.settings, &plan, &agent, today()).unwrap();
    assert_eq!(suggestion.change, Bump::Minor);
    assert_eq!(suggestion.release.version.as_deref(), Some("1.1.0"));
    assert!(agent.prompts.lock().unwrap()[0].contains("Bullet of run 12."));

    let done = approve(&p.approver(None), &plan, &suggestion.release).unwrap();
    assert_eq!(done.version.as_deref(), Some("1.1.0"));
    assert_eq!(done.unfilled, Vec::<String>::new());
    let mut files: Vec<&str> = done.places.iter().map(|p| p.file.as_str()).collect();
    files.sort();
    assert_eq!(
        files,
        ["CHANGELOG.md", "package.json", "since.js", "version.json"]
    );
    let branch = &done.branch;
    assert_eq!(p.repo.git(&["rev-parse", &format!("{branch}~2")]), main);
    assert_eq!(
        p.repo
            .git(&["log", "-1", "--format=%s", &format!("{branch}~1")]),
        "Export a theme"
    );
    assert!(p.show(branch, "CHANGELOG.md").starts_with(
        "# Changelog\n\n## [1.1.0] - 2026-12-18\n\n- Themes can be exported.\n\n## [1.0.0]"
    ));
    assert!(p.show(branch, "package.json").contains("\"1.1.0\""));
    assert!(p.show(branch, "version.json").contains("\"1.1.0\""));
    assert!(p.show(branch, "since.js").contains("'1.1.0'"));

    // XSI, main and the copy are as they were; no worktree is left.
    assert_eq!(p.repo.git(&["rev-parse", "XSI"]), xsi);
    assert_eq!(p.repo.git(&["rev-parse", "main"]), main);
    assert_eq!(p.show("XSI", "CHANGELOG.md"), CHANGELOG.trim());
    assert!(p.copy.path().join("half.txt").is_file());
    assert_eq!(worktrees(&p.repo.dir), trees);

    assert_eq!(p.stack(12).approved_branches, std::slice::from_ref(branch));
    assert_eq!(p.stack(12).place, Place::OnStack);
    assert_eq!(p.waiting(), Vec::<u32>::new());
    let log = run_log::load(&p.home, "proj").unwrap();
    let change = &log.entries[0].changes[0];
    assert_eq!(
        (change.kind, change.why.as_ref()),
        (ChangeKind::Approved, Some(branch))
    );
}

#[test]
fn two_runs_share_a_branch_and_skip_a_number_another_branch_took() {
    let p = Project::versioned("two");
    p.run(1, "First thing", &[("b.txt", "bee\n")]);
    p.run(2, "Second thing", &[("c.txt", "sea\n")]);
    p.run(3, "Third thing", &[("d.txt", "dee\n")]);
    assert_eq!(p.waiting(), [1, 2, 3]);
    let first = p.approve(&[1], Some("1.0.1")).unwrap();
    assert_eq!(p.waiting(), [2, 3]);

    let main = p.repo.git(&["rev-parse", "main"]);
    let taken = taken_versions(&p.home, &p.copy, &p.settings, &main).unwrap();
    assert!(taken.iter().any(|v| v.to_string() == "1.0.1"), "{taken:?}");
    for bad in ["1.0.1", "1.0.0", "2"] {
        assert!(p.approve(&[2, 3], Some(bad)).is_err(), "{bad}");
    }
    assert!(!p.has_branch("xsi-2-3-*"));

    // The person's own number.
    let done = p.approve(&[3, 2], Some("v2.0.0")).unwrap();
    assert_eq!(done.branch, "xsi-2-3-second-thing");
    assert_ne!(done.branch, first.branch);
    let log = p.show(&done.branch, "CHANGELOG.md");
    assert!(
        log.contains("## [2.0.0] - 2026-12-18\n\n- Bullet of run 2.\n- Bullet of run 3.\n"),
        "{log}"
    );
    assert_eq!(
        p.repo
            .git(&["rev-list", "--count", &format!("main..{}", done.branch)]),
        "3"
    );
    assert_eq!(p.waiting(), Vec::<u32>::new());

    // The same runs again: a number is added to the taken name, and both
    // branches' versions stay taken.
    assert_eq!(p.plan(&[2, 3]).branch, "xsi-2-3-second-thing-2");
    let again = p.approve(&[2, 3], Some("2.0.1")).unwrap();
    assert_eq!(
        p.stack(2).approved_branches,
        [done.branch.clone(), again.branch.clone()]
    );
    let taken = taken_versions(&p.home, &p.copy, &p.settings, &main).unwrap();
    for number in ["2.0.0", "2.0.1"] {
        assert!(taken.iter().any(|v| v.to_string() == number), "{taken:?}");
    }
    assert!(pull_request_text(&p.home, &p.copy, &done.branch).is_ok());
}

#[test]
fn a_run_that_needs_an_earlier_one_says_so() {
    let p = Project::new("needs", &[]);
    p.run(
        1,
        "Change line two",
        &[("a.txt", "one\nTWO\nthree\nfour\nfive\nsix\nseven\n")],
    );
    p.run(2, "Unrelated", &[("b.txt", "bee\n")]);
    p.run(
        3,
        "Change it again",
        &[("a.txt", "one\nTWO!\nthree\nfour\nfive\nsix\nseven\n")],
    );
    let plan = p.plan(&[3]);
    assert_eq!(
        plan.needs,
        vec![Need {
            run: 3,
            needs: vec![1]
        }]
    );
    assert_eq!(plan.runs, [3]);
    assert_eq!(p.plan(&[1, 3]).needs, vec![]);
}

#[test]
fn a_run_that_cannot_fit_leaves_nothing_behind() {
    let p = Project::versioned("unfit");
    p.run(
        1,
        "Change line two",
        &[("a.txt", "one\nTWO\nthree\nfour\nfive\nsix\nseven\n")],
    );
    p.repo
        .write("a.txt", "one\nzwei\nthree\nfour\nfive\nsix\nseven\n");
    p.repo.commit("Main moved on");
    let before = (
        p.repo.git(&["for-each-ref"]),
        worktrees(&p.repo.dir),
        load_runs(&p.home, "proj").unwrap(),
    );
    let refused = p.approve(&[1], Some("1.0.1")).unwrap_err();
    assert!(refused.why.contains("a.txt"), "{}", refused.why);
    assert!(!refused.offer_after_run);
    assert_eq!(
        before,
        (
            p.repo.git(&["for-each-ref"]),
            worktrees(&p.repo.dir),
            load_runs(&p.home, "proj").unwrap(),
        )
    );

    // A repair makes it fit: what it dropped comes back with the answer.
    let report = r#"{"files":[{"file":"a.txt","did":"kept both","dropped":"the capitals","why":"main won"}],"unsure":["the order"],"stillDoesItsJob":true,"reason":"still there"}"#;
    let agent = RepairThenReport {
        fix: Pretend::new(
            "unfit fix",
            "a.txt",
            "one\nZWEI\nthree\nfour\nfive\nsix\nseven\n",
        ),
        report: report.to_string(),
    };
    let done = approve(
        &p.approver(Some(&agent)),
        &p.plan(&[1]),
        &release(&[1], Some("1.0.1")),
    )
    .unwrap();
    assert_eq!(done.repaired, [1]);
    assert_eq!(done.dropped.len(), 1);
    assert_eq!(done.unsure, ["the order"]);
    assert!(p.show(&done.branch, "a.txt").contains("ZWEI"));
}

/// The pretend agent fixes the file; the report is left beside it.
struct RepairThenReport {
    fix: Pretend,
    report: String,
}

impl RepairAgent for RepairThenReport {
    fn signals(&self) -> (String, String) {
        self.fix.signals()
    }

    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome {
        write(folder, "specs/_xsi/repair.json", &self.report);
        self.fix.run(folder, prompt, limit)
    }
}

#[test]
fn a_check_that_fails_twice_refuses_the_branch() {
    let p = Project::new(
        "checks",
        &[(
            "check.mjs",
            "import fs from 'node:fs';\nif (fs.existsSync('b.txt')) process.exit(1);\n",
        )],
    );
    p.run(1, "Breaks the check", &[("b.txt", "bee\n")]);
    let mut settings = p.settings.clone();
    settings.check_command = "node check.mjs".into();
    let mut approver = p.approver(None);
    approver.project = &settings;
    approver.run_going = true;
    let refused = approve(&approver, &p.plan(&[1]), &release(&[1], None)).unwrap_err();
    assert!(refused.offer_after_run, "{}", refused.why);
    assert!(!p.has_branch("xsi-*"));
    assert!(!p.stack(1).approved);
}

#[test]
fn an_unreleased_heading_takes_the_bullets_and_no_version_changes() {
    let p = Project::new(
        "unreleased",
        &[
            (
                "CHANGELOG.md",
                "# Changelog\n\n## Unreleased\n\n## 1.0.0\n\n- Old.\n",
            ),
            ("package.json", "{\n  \"version\": \"1.0.0\"\n}\n"),
        ],
    );
    p.run(1, "A thing", &[("b.txt", "bee\n")]);
    let done = p.approve(&[1], Some("9.9.9")).unwrap();
    assert_eq!(done.version, None);
    assert_eq!(done.places.len(), 1);
    assert!(p
        .show(&done.branch, "CHANGELOG.md")
        .starts_with("# Changelog\n\n## Unreleased\n\n- Bullet of run 1.\n\n## 1.0.0"));
    assert!(p.show(&done.branch, "package.json").contains("1.0.0"));
}

#[test]
fn a_release_that_touches_an_off_limits_file_is_not_committed() {
    let mut p = Project::versioned("release off limits");
    p.run(1, "A thing", &[("b.txt", "bee\n")]);
    p.settings.off_limits_files = vec!["version.json".into()];
    let refused = p.approve(&[1], Some("1.1.0")).unwrap_err();
    assert!(
        refused.why.contains("last commit was not made") && refused.why.contains("version.json"),
        "{}",
        refused.why
    );
    assert_eq!(p.waiting(), [1]);
    assert!(!p.has_branch("xsi-*"), "no branch is left");
}

#[test]
fn a_number_kept_only_in_the_changelog_is_reported() {
    let p = Project::new(
        "heading-only",
        &[("CHANGELOG.md", "# Changelog\n\n## [1.0.0]\n\n- Old.\n")],
    );
    p.run(1, "A thing", &[("b.txt", "bee\n")]);
    let done = p.approve(&[1], Some("1.1.0")).unwrap();
    assert_eq!(done.version.as_deref(), Some("1.1.0"));
}

#[test]
fn a_project_with_neither_gets_neither_unless_asked_to_start_one() {
    let mut p = Project::new("neither", &[]);
    p.run(1, "A thing", &[("b.txt", "bee\n")]);
    let done = p.approve(&[1], None).unwrap();
    assert_eq!(done.places, vec![]);
    assert_eq!(
        p.repo
            .git(&["rev-list", "--count", &format!("main..{}", done.branch)]),
        "1"
    );

    p.settings.changelog = ChangelogChoice::Start;
    let started = p.approve(&[1], None).unwrap();
    assert!(p
        .show(&started.branch, "CHANGELOG.md")
        .contains("- Bullet of run 1."));
}

#[test]
fn a_branch_is_pushed_only_on_the_call() {
    let p = Project::versioned("push");
    p.run(1, "A thing", &[("b.txt", "bee\n")]);
    let bare = server("push");
    p.repo
        .git(&["remote", "add", "origin", &bare.to_string_lossy()]);
    p.repo.git(&["push", "-q", "-u", "origin", "main"]);
    let done = p.approve(&[1], Some("1.0.1")).unwrap();
    let on_server = |name: &str| {
        try_git(&bare, &["rev-parse", "--verify", "-q", name])
            .status
            .success()
    };
    assert!(!on_server(&done.branch), "nothing leaves by itself");
    for name in ["XSI", "main"] {
        assert!(push(&p.repo.dir, "main", name).is_err());
    }
    push(&p.repo.dir, "main", &done.branch).unwrap();
    assert!(on_server(&done.branch));
    assert!(!on_server("XSI"));

    // A folder is no git server: no pull request button.
    assert!(!can_open_pull_request(
        &p.repo.dir,
        "main",
        &Tools::default()
    ));
    let (title, body) = pull_request_text(&p.home, &p.copy, &done.branch).unwrap();
    assert_eq!(title, "A thing");
    assert_eq!(body, "- Run 1: What run 1 did.");
}

#[test]
fn a_rejected_middle_run_leaves_and_can_be_put_back() {
    let p = Project::versioned("reject");
    p.run(1, "First thing", &[("b.txt", "bee\n")]);
    p.run(2, "Second thing", &[("c.txt", "sea\n")]);
    p.run(3, "Third thing", &[("c.txt", "sea\nmore\n")]);
    p.run(4, "Fourth thing", &[("d.txt", "dee\n")]);
    assert_eq!(newer_runs_touching(&p.home, &p.copy, 2).unwrap(), [3]);
    assert_eq!(
        newer_runs_touching(&p.home, &p.copy, 1).unwrap(),
        Vec::<u32>::new()
    );

    reject(&p.home, &p.copy, 1, RejectReason::NotNow, Utc::now()).unwrap();
    let mut listed = p.settings.clone();
    listed.ideas = vec!["Fourth  thing".into(), "Another".into()];
    save_project(&p.home, "proj", &listed).unwrap();
    reject(&p.home, &p.copy, 4, RejectReason::WrongIdea, Utc::now()).unwrap();
    assert_eq!(p.waiting(), [2, 3]);
    let leftovers = load_leftovers(&p.home, "proj").unwrap();
    assert_eq!(leftovers.leftovers[0].idea, "First thing");
    assert_eq!(leftovers.ended[0].why, EndedWhy::RejectedWrongIdea);
    // Off the person's list too: still on it, it would count as put back.
    assert_eq!(load_projects(&p.home).0["proj"].ideas, ["Another"]);
    let kept = p.stack(1).kept.last().cloned().unwrap();
    assert!(kept.starts_with("refs/xsi/proj/runs/1/rejected"), "{kept}");
    let rebuilt = p.rebuild();
    assert_eq!(rebuilt.runs, [2, 3]);
    assert!(!try_git(&p.repo.dir, &["cat-file", "-e", "XSI:b.txt"])
        .status
        .success());

    // After approving: the branch stays as it was.
    let done = p.approve(&[2], Some("1.0.1")).unwrap();
    reject(&p.home, &p.copy, 2, RejectReason::BadlyBuilt, Utc::now()).unwrap();
    assert_eq!(p.repo.git(&["rev-parse", &done.branch]), done.commit);
    let ideas = || std::fs::read_to_string(project_file(&p.home, "proj")).unwrap();
    assert!(ideas().contains("Second thing"));
    assert_eq!(load_leftovers(&p.home, "proj").unwrap().person.len(), 1);
    assert_eq!(p.waiting(), [3]);

    // Another idea the same run kept: putting the run back leaves it.
    let mut leftovers = load_leftovers(&p.home, "proj").unwrap();
    leftovers.keep_leftover(Leftover {
        idea: "Another of run 1".into(),
        run: 1,
        ..Leftover::default()
    });
    save_leftovers(&p.home, "proj", &leftovers).unwrap();

    for number in [1, 2, 4] {
        put_back(&p.home, &p.copy, number, Utc::now()).unwrap();
        assert_eq!(p.stack(number).place, Place::Aside);
    }
    assert!(!ideas().contains("Second thing"));
    let leftovers = load_leftovers(&p.home, "proj").unwrap();
    let kept: Vec<&str> = leftovers
        .leftovers
        .iter()
        .map(|l| l.idea.as_str())
        .collect();
    assert_eq!(kept, ["Another of run 1"]);
    assert!(leftovers.ended.is_empty());
    assert!(leftovers.person.is_empty());
    let mut settings = p.settings.clone();
    settings.limits.waiting_runs = 10;
    let rebuilt = rebuild::rebuild(&Builder {
        home: &p.home,
        copy: &p.copy,
        project: &settings,
        main: p.repo.git(&["rev-parse", "main"]),
        on_main: None,
        agent: None,
        repair_limit: Duration::from_secs(60),
    })
    .unwrap();
    assert_eq!(rebuilt.came_back, [1, 2, 4]);
    // Run 3 was built on run 2: set aside while 2 was away, it comes back at
    // the rebuild after. Rejecting run 2 took its approval back, so it waits
    // to be judged again.
    assert_eq!(p.waiting(), [1, 2, 4]);
    let again = rebuild::rebuild(&Builder {
        home: &p.home,
        copy: &p.copy,
        project: &settings,
        main: p.repo.git(&["rev-parse", "main"]),
        on_main: None,
        agent: None,
        repair_limit: Duration::from_secs(60),
    })
    .unwrap();
    assert_eq!(again.came_back, [3]);
    assert_eq!(p.waiting(), [1, 2, 3, 4]);
}

#[test]
fn merging_one_run_and_rejecting_another_leaves_main_plus_the_rest() {
    let p = Project::versioned("merge");
    p.run(1, "First thing", &[("b.txt", "bee\n")]);
    p.run(2, "Second thing", &[("c.txt", "sea\n")]);
    p.run(3, "Third thing", &[("d.txt", "dee\n")]);
    let done = p.approve(&[1], Some("1.0.1")).unwrap();
    p.repo.git(&["merge", "-q", "--no-ff", &done.branch]);
    reject(&p.home, &p.copy, 2, RejectReason::Skipped, Utc::now()).unwrap();
    let rebuilt = p.rebuild();
    assert_eq!(rebuilt.dropped_in_main, [1]);
    assert_eq!(rebuilt.runs, [3]);
    assert_eq!(p.repo.git(&["diff", "--name-only", "main", "XSI"]), "d.txt");
    assert_eq!(p.waiting(), [3]);
}

#[test]
fn a_fill_that_does_not_match_is_listed() {
    let p = Project::versioned("fills");
    p.run_noting(
        1,
        "A thing",
        &[("b.txt", "bee\n")],
        vec![NeedsVersion {
            file: "since.js".into(),
            place: "the since note".into(),
            what: "the version".into(),
        }],
    );
    let mut given = release(&[1], Some("1.0.1"));
    given.fills = vec![Fill {
        file: "since.js".into(),
        find: "not there".into(),
        replace: "{version}".into(),
    }];
    let done = approve(&p.approver(None), &p.plan(&[1]), &given).unwrap();
    assert_eq!(done.unfilled, ["since.js: the since note (the version)"]);
}

#[cfg(windows)]
#[test]
fn approve_never_writes_through_a_link_the_setup_command_makes() {
    let mut p = Project::versioned("setup link");
    let outside = folder("setup link outside");
    write(&outside, "theme.txt", "mine\n");
    p.run(3, "A theme", &[("shared/theme.txt", "the run's\n")]);
    p.settings.setup_command = format!(
        "node -e \"const fs=require('fs');if(!fs.lstatSync('shared').isSymbolicLink()){{fs.rmSync('shared',{{recursive:true}});fs.symlinkSync('{}','shared','junction')}}\"",
        outside.to_string_lossy().replace('\\', "/")
    );
    let done = p.approve(&[3], Some("1.0.1")).unwrap();
    assert_eq!(p.show(&done.branch, "shared/theme.txt"), "the run's");
    assert_eq!(
        std::fs::read_to_string(outside.join("theme.txt")).unwrap(),
        "mine\n"
    );
}

#[test]
fn commits_no_run_knows_are_kept_before_the_branch_moves() {
    let p = Project::versioned("unknown commits");
    p.run(1, "First", &[("b.txt", "b\n")]);
    p.run(2, "Second", &[("c.txt", "c\n")]);
    let refs = || {
        p.repo.git(&[
            "for-each-ref",
            "--format=%(refname)",
            "refs/xsi/proj/branch/",
        ])
    };
    let head = p.stack(2).head;
    // Its own runs need no ref of that kind, moved or not.
    p.rebuild();
    assert_eq!(refs(), "");
    // As in a project removed and added again: the runs are known no more.
    let runs = rebuild::run_file(&p.home, "proj", 1);
    std::fs::remove_dir_all(runs.parent().unwrap().parent().unwrap()).unwrap();
    p.rebuild();
    let main = p.repo.git(&["rev-parse", "main"]);
    assert_eq!(p.repo.git(&["rev-parse", "XSI"]), main);
    let kept = refs();
    assert_eq!(kept.lines().count(), 1, "{kept}");
    assert_eq!(p.repo.git(&["rev-parse", &kept]), head);
    // Nothing new to keep the next time.
    p.rebuild();
    assert_eq!(refs(), kept);
}

#[test]
fn a_damaged_run_file_holds_the_rebuild_back_until_it_is_dealt_with() {
    let p = Project::versioned("damaged run");
    p.run(1, "First", &[("b.txt", "b\n")]);
    let head = p.stack(1).head;
    let file = rebuild::run_file(&p.home, "proj", 1);
    let good = std::fs::read(&file).unwrap();
    std::fs::write(&file, "{\"stack\": ").unwrap();
    load_runs(&p.home, "proj").unwrap_err();
    let why = load_runs(&p.home, "proj").unwrap_err();
    assert!(why.contains("is damaged"), "{why}");
    let main = p.repo.git(&["rev-parse", "main"]);
    let built = rebuild::rebuild(&Builder {
        home: &p.home,
        copy: &p.copy,
        project: &p.settings,
        main,
        on_main: None,
        agent: None,
        repair_limit: Duration::from_secs(60),
    });
    assert!(built.is_err());
    assert_eq!(p.repo.git(&["rev-parse", "XSI"]), head);
    std::fs::write(&file, good).unwrap();
    assert_eq!(p.waiting(), [1]);
}

#[test]
fn a_run_on_an_approved_one_can_be_approved_with_it() {
    let p = Project::versioned("needs approved");
    p.run(1, "First", &[("b.txt", "b\n")]);
    p.run(2, "Second", &[("b.txt", "b\nmore\n")]);
    p.approve(&[1], Some("1.1.0")).unwrap();
    assert_eq!(p.waiting(), [2]);
    assert_eq!(p.plan(&[2]).needs[0].needs, [1]);
    assert!(p.plan(&[1, 2]).needs.is_empty());
    let done = p.approve(&[1, 2], Some("1.2.0")).unwrap();
    assert_eq!(p.show(&done.branch, "b.txt"), "b\nmore");
}

#[test]
fn a_long_idea_is_cut_in_the_title_and_whole_in_the_text() {
    let p = Project::versioned("long idea");
    let idea = format!("Name the file\nthat failed {}", "and say why ".repeat(30));
    p.run(1, &idea, &[("b.txt", "b\n")]);
    let done = p.approve(&[1], Some("1.0.1")).unwrap();
    let (title, body) = pull_request_text(&p.home, &p.copy, &done.branch).unwrap();
    assert!(
        title.starts_with("Name the file that failed and say why"),
        "{title}"
    );
    assert!(title.ends_with("..."), "{title}");
    assert!(
        title.chars().count() <= 200 && !title.contains('\n'),
        "{title}"
    );
    assert!(body.contains(idea.trim()), "{body}");
    assert!(body.ends_with("- Run 1: What run 1 did."), "{body}");
}

#[test]
fn a_rewritten_commit_on_main_leaves_no_ref_behind() {
    let p = Project::versioned("amended main");
    p.run(1, "First", &[("b.txt", "b\n")]);
    for n in 0..3 {
        p.repo.write("mine.txt", &format!("{n}\n"));
        commit_all(&p.repo.dir, "Mine");
        p.rebuild();
        p.repo
            .git(&["commit", "-q", "--amend", "-m", &format!("Mine, again {n}")]);
        p.rebuild();
    }
    assert_eq!(p.repo.git(&["for-each-ref", "refs/xsi/proj/branch/"]), "");
    assert_eq!(p.waiting(), [1]);
}

#[test]
fn a_run_whose_commits_are_gone_is_named_and_can_be_rejected() {
    let p = Project::versioned("cloned again");
    p.run(1, "First thing", &[("b.txt", "bee\n")]);
    p.run(2, "Second thing", &[("c.txt", "sea\n")]);
    // Another repository in the same place knows none of the runs' commits.
    std::fs::remove_dir_all(p.repo.dir.join(".git")).unwrap();
    std::fs::remove_dir_all(p.copy.path()).unwrap();
    git(&p.repo.dir, &["init", "-q", "-b", "main"]);
    commit_all(&p.repo.dir, "Cloned again");
    make_copy(&p.copy).unwrap();
    let builder = Builder {
        home: &p.home,
        copy: &p.copy,
        project: &p.settings,
        main: p.repo.git(&["rev-parse", "main"]),
        on_main: None,
        agent: None,
        repair_limit: Duration::from_secs(60),
    };
    let why = rebuild::rebuild(&builder).unwrap_err();
    assert!(why.contains("commits of run 1 are no longer"), "{why}");
    let why = plan_approval(&p.home, &p.copy, &p.settings, &[2]).unwrap_err();
    assert!(why.contains("commits of run 2 are no longer"), "{why}");
    // Set aside, Try again leaves it there: on the branch it would hold up
    // every rebuild. And a run said to be in main needs no commits.
    let stand = |number: u32, place: Place| {
        let mut run = load_runs(&p.home, "proj").unwrap()[&number].clone();
        run.stack.place = place;
        rebuild::save_run(&p.home, "proj", number, &run).unwrap();
    };
    stand(2, Place::Aside);
    let why = rebuild::try_again(&builder, 2).unwrap_err();
    assert!(why.contains("cannot be tried again"), "{why}");
    assert_eq!(p.stack(2).place, Place::Aside);
    rebuild::answer_in_main(&p.home, &p.copy, 1, true).unwrap();
    assert_eq!(p.stack(1).place, Place::InMain);
    stand(1, Place::OnStack);
    stand(2, Place::OnStack);
    for run in [1, 2] {
        assert!(newer_runs_touching(&p.home, &p.copy, run)
            .unwrap()
            .is_empty());
        reject(&p.home, &p.copy, run, RejectReason::NotNow, Utc::now()).unwrap();
        assert!(p.stack(run).kept.is_empty());
        put_back(&p.home, &p.copy, run, Utc::now()).unwrap_err();
    }
    rebuild::rebuild(&builder).unwrap();
    // A git that cannot answer is no "gone": nothing is rejected on it.
    p.run(3, "Third thing", &[("d.txt", "dee\n")]);
    std::fs::rename(&p.repo.dir, p.repo.dir.with_extension("away")).unwrap();
    reject(&p.home, &p.copy, 3, RejectReason::NotNow, Utc::now()).unwrap_err();
    assert_eq!(p.waiting(), [3]);
}
