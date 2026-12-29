//! What the window's commands do, on throwaway folders (Phase 11).

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::{Local, TimeZone};
use git_fixture::{commit_all, folder, git, Repo};
use plan2code_xsi_lib::approve::suggest_version_files;
use plan2code_xsi_lib::clock::{Clock, SystemClock};
use plan2code_xsi_lib::commands::{
    add, agent_views, branches, changed, first_run, inside_project, project_view, read_theme,
    set_private, state_view, switch, try_command, update, Window,
};
use plan2code_xsi_lib::door::Door;
use plan2code_xsi_lib::line::LineBook;
use plan2code_xsi_lib::schedule::Schedule;
use plan2code_xsi_lib::scheduler::{RealAgents, Scheduler, Shared};
use plan2code_xsi_lib::settings::{load_app, load_projects, ProjectSettings, Ticked};
use serde_json::{json, Map, Value};

fn window(home: &Path) -> Window {
    Window {
        home: home.to_path_buf(),
        door: None,
        scheduler: None,
        suggesting: Default::default(),
        trying: Default::default(),
    }
}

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

fn patch(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

/// A project added to a fresh XSI folder: (home, repo, name).
fn added(tag: &str) -> (PathBuf, Repo, String) {
    let home = folder(&format!("{tag} home"));
    let repo = Repo::new(tag);
    let done = add(&home, &repo.dir).unwrap();
    assert_eq!(done.problems, Vec::<String>::new());
    (home, repo, done.name.unwrap())
}

#[test]
fn a_folder_is_added_once_and_a_wrong_one_says_why() {
    let home = folder("add home");
    let plain = folder("add plain");
    let refused = add(&home, &plain).unwrap();
    assert!(refused.name.is_none());
    assert!(refused.problems[0].contains("not a git repository"));
    assert!(load_projects(&home).0.is_empty());

    let repo = Repo::new("add");
    repo.write("package.json", "{\"version\":\"1.0.0\"}\n");
    repo.write("package-lock.json", "{}\n");
    commit_all(&repo.dir, "A package");
    let name = add(&home, &repo.dir).unwrap().name.unwrap();
    let project = &load_projects(&home).0[&name];
    assert_eq!(project.setup_command, "npm ci");
    assert!(!project.on && !project.setup_confirmed);
    assert_eq!(project.main_branch, "main");
    assert_eq!(add(&home, &repo.dir).unwrap().name.unwrap(), name);
    assert_eq!(load_projects(&home).0.len(), 1);
    // Nothing is written into the project's folder.
    assert_eq!(git(&repo.dir, &["status", "--porcelain"]), "");
    assert_eq!(branches(&repo.dir), ["main"]);
}

#[test]
fn a_change_is_kept_in_shape() {
    let before = ProjectSettings {
        agent: "claude".into(),
        setup_command: "npm ci".into(),
        setup_confirmed: true,
        ticked: Ticked {
            warning: true,
            services_agent: Some("claude".into()),
        },
        ..ProjectSettings::default()
    };
    let after = changed(
        &before,
        &patch(json!({
            "goals": [" Faster ", "", "Simpler"],
            "limits": { "hours": 0, "phases": 4, "waitingRuns": 0 },
            "setupCommand": "npm install",
            "agent": "devin",
            "schedule": { "kind": "repeat", "minutes": 60 },
        })),
    )
    .unwrap();
    assert_eq!(after.goals, ["Faster", "Simpler"]);
    assert_eq!((after.limits.hours, after.limits.waiting_runs), (1, 1));
    assert!(!after.setup_confirmed, "a new command is not confirmed");
    assert_eq!(after.ticked.services_agent, None);
    assert!(after.ticked.warning);
    assert!(matches!(after.schedule, Some(Schedule::Repeat { .. })));
    for field in ["on", "folder", "privateFiles"] {
        assert!(changed(&before, &patch(json!({ field: true }))).is_err());
    }
    assert!(changed(&before, &patch(json!({ "limits": "lots" }))).is_err());
}

#[test]
fn turning_on_needs_everything_and_losing_a_need_turns_off() {
    let (home, _repo, name) = added("turn");
    let window = window(&home);
    let refused = switch(&window, &name, true).unwrap_err();
    assert!(refused.contains("goal") && refused.contains("I understand"));
    let view = project_view(&window, &name).unwrap();
    let keys: Vec<_> = view.missing.iter().map(|m| (m.key, m.step)).collect();
    assert_eq!(
        keys,
        [
            ("goal", 2),
            ("warning", 4),
            ("agentTest", 1),
            ("setup", 1),
            ("schedule", 4)
        ]
    );

    // A passed test on file, and everything else filled in.
    std::fs::write(
        home.join("agent-tests.json"),
        r#"{"schema":1,"agents":{"claude":{"version":null,"passed":true,"reason":null,"at":"x"}}}"#,
    )
    .unwrap();
    let view = update(
        &window,
        &name,
        &patch(json!({
            "agent": "claude",
            "goals": ["Faster"],
            "setupNoneNeeded": true,
            "ticked": { "warning": true, "servicesAgent": "claude" },
            "schedule": { "kind": "set-times", "days": ["Wed"], "times": ["02:00:00"] },
        })),
    )
    .unwrap();
    assert!(view.missing.is_empty());
    assert!(view.first_run.unwrap().starts_with("Wednesday, "));
    assert!(switch(&window, &name, true).unwrap().settings.on);
    let view = update(&window, &name, &patch(json!({ "goals": [] }))).unwrap();
    assert!(!view.settings.on);
    assert!(!switch(&window, &name, false).unwrap().settings.on);
}

#[test]
fn an_idea_with_no_goal_to_serve_is_marked() {
    let (home, _repo, name) = added("ideas");
    let window = window(&home);
    let view = update(
        &window,
        &name,
        &patch(json!({ "ideas": ["Rename themes"] })),
    )
    .unwrap();
    assert_eq!(view.passed_over, ["Rename themes"]);
    let view = update(&window, &name, &patch(json!({ "goals": ["Easier"] }))).unwrap();
    assert!(view.passed_over.is_empty());
    let state = state_view(&window);
    assert_eq!(state.projects.len(), 1);
    assert_eq!(state.problems.len(), 1, "no run part is said");
}

#[test]
fn the_first_run_is_the_next_turn() {
    let now = Local.with_ymd_and_hms(2026, 12, 15, 12, 0, 0).unwrap();
    let schedule: Schedule = serde_json::from_value(
        json!({ "kind": "set-times", "days": ["Wed"], "times": ["02:00:00"] }),
    )
    .unwrap();
    assert_eq!(
        first_run(&schedule, now).unwrap(),
        "Wednesday, December 16 at 2:00 AM"
    );
    let none: Schedule =
        serde_json::from_value(json!({ "kind": "set-times", "days": [], "times": [] })).unwrap();
    assert_eq!(first_run(&none, now), None);
}

#[test]
fn picked_paths_stay_inside_and_private_files_must_be_ignored() {
    let (home, repo, name) = added("pick");
    repo.write(".gitignore", ".env\n");
    repo.write(".env", "A=1\n");
    repo.write("docs/a.md", "a\n");
    let inside =
        inside_project(&repo.dir, &[repo.dir.join(".env"), repo.dir.join("docs")]).unwrap();
    assert_eq!(inside, [".env", "docs/"]);
    assert!(inside_project(&repo.dir, std::slice::from_ref(&home)).is_err());
    let (view, refused) =
        set_private(&window(&home), &name, &[".env".into(), "README.md".into()]).unwrap();
    assert_eq!(view.settings.private_files, [".env"]);
    assert!(refused[0].starts_with("README.md: "));
}

#[test]
fn version_files_are_those_at_the_newest_version() {
    let repo = Repo::new("versions");
    repo.write("package.json", "{\"version\":\"1.2.0\"}\n");
    repo.write("version.json", "{\"version\":\"0.9.0\"}\n");
    commit_all(&repo.dir, "Manifests");
    assert_eq!(
        suggest_version_files(&repo.dir, "main"),
        (Vec::<String>::new(), false),
        "with no tag and no changelog nothing is known"
    );
    git(&repo.dir, &["tag", "v1.2.0"]);
    assert_eq!(
        suggest_version_files(&repo.dir, "main"),
        (vec!["package.json".to_string()], false)
    );
    repo.write("CHANGELOG.md", "# Changes\n\n## 0.9.0\n");
    commit_all(&repo.dir, "A changelog");
    assert_eq!(
        suggest_version_files(&repo.dir, "main"),
        (
            vec!["package.json".to_string(), "version.json".to_string()],
            true
        )
    );
}

#[test]
fn the_window_holds_a_project_from_the_scheduler_while_it_uses_the_copy() {
    let (home, _repo, name) = added("hold");
    let scheduler = scheduler(&home);
    let held = scheduler.hold(&name).unwrap();
    assert!(scheduler.hold(&name).is_err());
    drop(held);
    let window = Window {
        home: home.clone(),
        door: None,
        scheduler: Some(scheduler),
        suggesting: Default::default(),
        trying: Default::default(),
    };
    let none = try_command(&window, &name, "setup", "").unwrap_err();
    assert_eq!(none, "Type the command first.");
    update(
        &window,
        &name,
        &patch(json!({ "setupCommand": "git --version" })),
    )
    .unwrap();
    assert!(try_command(&window, &name, "setup", "").unwrap().ok);
    let copy = load_app(&home).unwrap().copies_folder(&home).join(&name);
    assert!(copy.join("README.md").is_file(), "it ran in XSI's copy");
}

#[test]
fn every_agent_is_listed_with_a_reason_when_it_cannot_be_used() {
    git_fixture::base();
    let agents = agent_views();
    assert!(agents.iter().any(|a| a.id == "claude"));
    assert!(agents.iter().all(|a| !a.tried.is_empty()));
    // The tests' home is a made-up one, so this is their own agents file.
    let file = plan2code_app_lib::agents::agents_file().unwrap();
    assert!(file.starts_with(git_fixture::base()), "{}", file.display());
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(
        &file,
        r#"{"schema":1,"agents":[{"id":"nowhere","name":"Nowhere","command":"xsi-test-no-such-agent","args":["{prompt}"]}]}"#,
    )
    .unwrap();
    let agents = agent_views();
    std::fs::remove_file(&file).unwrap();
    let missing = agents.iter().find(|a| a.id == "nowhere").expect("listed");
    assert_eq!(
        missing.why_not.as_deref(),
        Some("Not found on this computer.")
    );
}

#[test]
fn the_theme_comes_from_the_installed_console() {
    let home = folder("theme home");
    let console = folder("theme console");
    assert!(read_theme(&home, &console).is_err());
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console");
    std::fs::write(console.join("console-dir"), source.display().to_string()).unwrap();
    let plain = read_theme(&home, &console).unwrap();
    assert_eq!(plain["mode"], "system");
    assert_eq!(plain["halves"].as_array().unwrap().len(), 2);
    assert!(plain["values"].is_null());
    std::fs::write(
        console.join("looks.json"),
        r#"{"looks":{"theme":"light","accent":"violet","themeId":"builtin/outrun"}}"#,
    )
    .unwrap();
    let themed = read_theme(&home, &console).unwrap();
    assert_eq!(themed["mode"], "light");
    assert!(themed["values"]["halves"]["light"]["bg"].is_string());
    assert_eq!(themed["accent"]["light"].as_array().unwrap().len(), 4);
}
