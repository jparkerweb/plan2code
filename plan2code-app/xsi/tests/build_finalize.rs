//! Build, Finalize and the log (Phase 8): the app's own Implementation Loop,
//! run from its library by XSI's loop host with no window, the fake agent as
//! the terminal and the test as the pretend agent behind it (it writes the
//! phase's console session and its report, as a real agent's `open --loop`
//! would), XSI's real door and guard as the quick check, and Plan2Code's own
//! scripts as the loop's checks. Then the checks after the last phase,
//! Finalize, XSI's last commit and the log, with a pretend step agent.

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use git_fixture::{base, Repo};
use plan2code_app_lib::agents::{Agent, CustomAgent};
use plan2code_app_lib::loop_driver::Limits;
use plan2code_app_lib::loop_report;
use plan2code_app_lib::models::StrengthRow;
use plan2code_xsi_lib::agent_entry::{Limit, Unattended};
use plan2code_xsi_lib::agent_runner::{self, Outcome, RunContext};
use plan2code_xsi_lib::checks::{CheckResult, NOT_BUILT};
use plan2code_xsi_lib::door::{install_tool, Door};
use plan2code_xsi_lib::guard::{self, CheckJob, CheckJobs};
use plan2code_xsi_lib::run::loop_host::{
    BuildOptions, BuildResult, BuildRun, OnAgent, PhaseAgent, OPEN_FAILURES,
};
use plan2code_xsi_lib::run::prompts::{fill_rules, resolve_models, write_rules, Models};
use plan2code_xsi_lib::run::record::{EndKind, RunRecord};
use plan2code_xsi_lib::run::retry::{restore_spec_copy, Tried};
use plan2code_xsi_lib::run::steps::{
    check_document, AfterChecks, Drive, Reached, StepAgent, StepEnd, StepJob, ARCHIVE_DIR,
    SUMMARY_JSON,
};
use plan2code_xsi_lib::run::{Skills, Step};
use plan2code_xsi_lib::run_log;
use plan2code_xsi_lib::safe_env::safe_env;
use plan2code_xsi_lib::settings::ProjectSettings;
use serde_json::{json, Value};

const FEATURE: &str = "share-notes";
const SPEC: &str = "specs/share-notes";
const GOAL: &str = "Make notes easier to share with other hikers";
const IDEA: &str = "Share a note by link";

/* ------------------------------------------------------------ the world */

struct World {
    console_home: PathBuf,
    skills: Skills,
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        if entry.path().is_file() {
            std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

/// The installed pieces, made once: a console folder whose `console.mjs`
/// answers every post (no page, no server), the skill scripts beside it, and
/// the console home, all under the test's own base.
fn world() -> &'static World {
    static WORLD: OnceLock<World> = OnceLock::new();
    WORLD.get_or_init(|| {
        let base = base();
        // The session XSI was started from must not reach it; then the test's
        // own console places, which every agent it starts inherits.
        agent_runner::scrub_inherited_env();
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src");
        let skill = base.join("loop skill");
        let console = skill.join("references").join("web-console");
        copy_dir(&src.join("skill-scripts"), &skill.join("scripts"));
        std::fs::create_dir_all(&console).unwrap();
        std::fs::copy(
            src.join("web-console/spec-files.mjs"),
            console.join("spec-files.mjs"),
        )
        .unwrap();
        std::fs::write(
            console.join("console.mjs"),
            "import fs from 'node:fs';\nif (process.argv.includes('-')) { try { fs.readFileSync(0); } catch {} }\nconsole.log(JSON.stringify({ ok: true }));\n",
        )
        .unwrap();
        let console_home = base.join("console home");
        std::fs::create_dir_all(console_home.join("sessions")).unwrap();
        std::env::set_var("PLAN2CODE_CONSOLE_DIR", &console);
        std::env::set_var("PLAN2CODE_CONSOLE_HOME", &console_home);

        let skills_root = base.join("skills");
        for name in ["plan2code-2-document", "plan2code-4-finalize"] {
            let skill = skills_root.join(name);
            copy_dir(&src.join("skill-scripts"), &skill.join("scripts"));
            copy_dir(&console, &skill.join("references").join("web-console"));
            std::fs::write(skill.join("SKILL.md"), "# a skill\n").unwrap();
        }
        World {
            console_home,
            skills: Skills {
                root: Some(skills_root),
            },
        }
    })
}

/// One scenario at a time: they share the console home and open terminals.
fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

fn fake_agent_path() -> PathBuf {
    static BUILD: std::sync::Once = std::sync::Once::new();
    BUILD.call_once(|| {
        let status = std::process::Command::new(env!("CARGO"))
            .args(["build", "-p", "fake-agent"])
            .status()
            .expect("run cargo");
        assert!(status.success(), "could not build the fake agent");
    });
    let exe = std::env::current_exe().unwrap();
    let path = exe
        .parent()
        .and_then(|deps| deps.parent())
        .unwrap()
        .join(format!("fake-agent{}", std::env::consts::EXE_SUFFIX));
    assert!(path.exists(), "{} is missing", path.display());
    path
}

fn fake_agent() -> Agent {
    Agent::Custom(CustomAgent {
        id: "fake".into(),
        name: "Fake agent".into(),
        command: fake_agent_path().to_string_lossy().into_owned(),
        args: vec!["{model}".into(), "{prompt}".into()],
        prompt: String::new(),
        bypass_args: vec![],
        model_args: vec!["--model".into(), "{model}".into()],
        models: vec![],
    })
}

fn rows() -> BTreeMap<String, StrengthRow> {
    [
        ("thrifty", "small-1"),
        ("balanced", "middle-2"),
        ("best", "large-3"),
    ]
    .into_iter()
    .map(|(w, m)| {
        (
            w.to_string(),
            StrengthRow {
                model: m.into(),
                effort: None,
            },
        )
    })
    .collect()
}

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn read(dir: &Path, file: &str) -> String {
    std::fs::read_to_string(dir.join(file)).unwrap_or_default()
}

/// The project's checks: every name in `results.json`'s `all`, failing when
/// it is in `failing`, printed as TAP.
const CHECK_SCRIPT: &str = "const fs = require('fs');\nconst r = JSON.parse(fs.readFileSync('results.json', 'utf8'));\nlet n = 0;\nfor (const name of r.all) { n++; console.log((r.failing.includes(name) ? 'not ok ' : 'ok ') + n + ' - ' + name); }\nprocess.exit(r.failing.length ? 1 : 0);\n";

fn results(failing: &[&str]) -> String {
    json!({ "all": ["links open", "notes save", "share works"], "failing": failing }).to_string()
}

/* -------------------------------------------------------- the scenario */

/// What the pretend agent does in a phase: changes the copy, then gives the
/// report it posts.
type PhaseScript = Arc<dyn Fn(u32, &Path) -> Value + Send + Sync>;

struct Scene {
    tag: String,
    home: PathBuf,
    copy: Repo,
    door: Arc<Door>,
    ctx: RunContext,
    record: RunRecord,
    rules: PathBuf,
    quick_check: String,
    models: Models,
    /// The first prompt of every phase agent, in order.
    prompts: Arc<Mutex<Vec<String>>>,
    jobs: Arc<CheckJobs>,
}

fn spec_files(copy: &Path, phases: u32) {
    let mut overview = String::from(
        "# Share - Overview\n\n**Status:** Not Started\n<!-- plan2code-format: 2 -->\n\n## Phase Checklist\n\n",
    );
    for n in 1..=phases {
        overview.push_str(&format!("- [ ] Phase {n}: Part {n}\n"));
        write(
            copy,
            &format!("{SPEC}/phase-{n}.md"),
            &format!("# Phase {n}: Part {n}\n\n**Status:** Not Started\n\n## Tasks\n\n- [ ] **Task {n}.1:** Do the work.\n\n## Notes\n\nNothing.\n"),
        );
    }
    write(copy, &format!("{SPEC}/overview.md"), &overview);
    write(copy, &format!("{SPEC}/ANSWERS.md"), "# Answers\n\n## Choices\n\n| Step | Question | Answer | Why | Check this |\n| --- | --- | --- | --- | --- |\n");
    write(
        copy,
        "specs/_xsi/idea.md",
        "# The idea\n\nShare a note by link.\n",
    );
}

impl Scene {
    fn new(tag: &str, phases: u32, commit_line: bool) -> Scene {
        let world = world();
        let home = git_fixture::folder(&format!("{tag} home"));
        let copy = Repo::new(tag);
        // The branch XSI makes the copy on.
        copy.git(&["checkout", "-q", "-b", "XSI"]);
        copy.write("check.cjs", CHECK_SCRIPT);
        copy.write("results.json", &results(&[]));
        copy.write(
            "package.json",
            "{\n  \"name\": \"notes\",\n  \"version\": \"1.0.0\"\n}\n",
        );
        copy.write("CHANGELOG.md", "# Changelog\n\n## 1.0.0\n\n- First.\n");
        copy.write("src/notes.js", "export const notes = [];\n");
        copy.commit("The project");
        spec_files(&copy.dir, phases);

        let settings = ProjectSettings {
            folder: copy.dir.clone(),
            agent: "fake".into(),
            goals: vec![GOAL.into()],
            off_limits_files: vec!["secret/".into()],
            check_command: "node check.cjs".into(),
            version_files: vec!["package.json".into()],
            commit_line,
            ..ProjectSettings::default()
        };
        let door = Door::start().unwrap();
        let jobs = Arc::new(CheckJobs::default());
        guard::connect(&door, Arc::clone(&jobs));
        let keys = door.open_run(tag);
        let tool = install_tool(&home).unwrap();
        let check_file = guard::write_check_file(&home, tag, &door.url(), &keys.check).unwrap();
        let quick_check = guard::check_command(&tool, &check_file);
        jobs.put(
            tag,
            CheckJob {
                copy: copy.dir.clone(),
                project: settings.clone(),
                base: copy.git(&["rev-parse", "HEAD"]),
            },
        );
        let mut record = RunRecord::start(&home, "p", &settings, chrono::Utc::now()).unwrap();
        record.feature = Some(FEATURE.into());
        record.idea = Some(IDEA.into());
        record.goal = Some(GOAL.into());
        record.save(&home).unwrap();
        let models = resolve_models(&fake_agent(), &rows(), &settings.strengths).unwrap();
        let rules = write_rules(&record.dir(&home), &fill_rules(&tool, &models).unwrap()).unwrap();
        let _ = &world.console_home;
        Scene {
            tag: tag.into(),
            home,
            ctx: RunContext {
                door: Arc::clone(&door),
                run: tag.into(),
                keys,
                tool,
            },
            door,
            copy,
            record,
            rules,
            quick_check,
            models,
            prompts: Arc::new(Mutex::new(Vec::new())),
            jobs,
        }
    }

    fn head(&self) -> String {
        self.copy.git(&["rev-parse", "HEAD"])
    }

    /// The pretend agent behind the fake agent's terminal: for each phase it
    /// opens the phase's console session, does `script`'s work, ticks the
    /// phase's tasks and posts the report.
    fn pretend(&self, script: PhaseScript) -> OnAgent {
        let tag = self.tag.clone();
        let prompts = Arc::clone(&self.prompts);
        let home = world().console_home.clone();
        Arc::new(move |agent: PhaseAgent| {
            let deadline = Instant::now() + Duration::from_secs(30);
            let args_now = |agent: &PhaseAgent| {
                let seen = agent.screen.spaced_tail();
                seen.find("ARGS ").map(|at| seen[at..].to_string())
            };
            loop {
                if args_now(&agent).is_some_and(|a| a.contains("--phase ") && a.contains("--guess"))
                {
                    break;
                }
                if Instant::now() > deadline || !agent.is_current() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            // The whole first prompt, its last line included.
            std::thread::sleep(Duration::from_millis(300));
            let args = args_now(&agent).unwrap_or_default();
            let phase: u32 = args
                .split("--phase ")
                .nth(1)
                .and_then(|rest| rest.split_whitespace().next())
                .and_then(|n| n.parse().ok())
                .expect("a phase number");
            prompts.lock().unwrap().push(args.clone());
            let sid = format!("{tag}-phase-{phase}-{}", agent.generation);
            let dir = home.join("sessions").join(&sid);
            std::fs::create_dir_all(&dir).unwrap();
            let post = |state: &Value| {
                let tmp = dir.join("state.json.tmp");
                std::fs::write(&tmp, state.to_string()).unwrap();
                std::fs::rename(&tmp, dir.join("state.json")).unwrap();
            };
            post(&json!({ "schema": 1, "loop": { "driving": true } }));
            assert!(agent.announce("implement-review", &sid));
            let report = script(phase, &agent.copy);
            // `phase-1.md`, or a longer name such as `phase-1-setup.md`.
            let spec = agent.copy.join(SPEC);
            let mut file = spec.join(format!("phase-{phase}.md"));
            if !file.is_file() {
                file = spec.join(format!("phase-{phase}-setup.md"));
            }
            let text = std::fs::read_to_string(&file).unwrap();
            std::fs::write(&file, text.replace("- [ ] **Task", "- [x] **Task")).unwrap();
            post(&json!({ "schema": 1, "loop": { "driving": true }, "loopOutcome": report }));
        })
    }

    fn build(&mut self, script: PhaseScript) -> BuildResult {
        let on_agent = self.pretend(script);
        self.build_with(on_agent)
    }

    fn build_with(&mut self, on_agent: OnAgent) -> BuildResult {
        self.build_from(on_agent, 1, None, Unattended::default())
    }

    fn build_from(
        &mut self,
        on_agent: OnAgent,
        from: u32,
        halt: Option<Arc<AtomicBool>>,
        part: Unattended,
    ) -> BuildResult {
        let mut run = BuildRun {
            home: &self.home,
            record: &mut self.record,
            copy: &self.copy.dir,
            checks: Arc::clone(&self.jobs),
            agent: fake_agent(),
            ctx: self.ctx.clone(),
            rules: self.rules.clone(),
            quick_check: self.quick_check.clone(),
            main_checks: CheckResult {
                built: true,
                ..CheckResult::default()
            },
            announce: None,
            options: BuildOptions {
                limits: Some(Limits {
                    watch_every: Duration::from_millis(50),
                    notice_wait: Duration::from_secs(30),
                    activity_every: Duration::from_millis(200),
                    commit_limit: Duration::from_secs(60),
                }),
                part: Some(part),
                rows: Some(rows()),
                on_agent: Some(on_agent),
                // Extra review rounds are the loop's own, tested there.
                review_rounds: Some(0),
                halt,
            },
        };
        run.build(from)
    }

    /// The commits after `base`, oldest first.
    fn commits_since(&self, base: &str) -> Vec<String> {
        let text = self
            .copy
            .git(&["rev-list", "--reverse", &format!("{base}..HEAD")]);
        text.lines().map(str::to_string).collect()
    }

    fn files_in(&self, commit: &str) -> Vec<String> {
        self.copy
            .git(&["show", "--name-only", "--format=", commit])
            .lines()
            .map(str::to_string)
            .collect()
    }
}

/// A report that passes every check of the loop's Smart pick.
fn report(phase: u32) -> Value {
    json!({
        "phase": phase,
        "result": "passed",
        "reason": null,
        "summary": format!("Built part {phase}"),
        "subject": format!("Build part {phase} of sharing"),
        "tests": { "ran": true, "passed": true, "summary": "3 pass", "failing": [], "expectedFailures": [] },
        "review": {
            "ran": true, "recheck": true,
            "triage": { "ran": true, "skipped": [] },
            "left": { "critical": 0, "warning": 0, "suggestion": 0 },
            "unfixed": [], "fixed": []
        },
        "tasks": { "blocked": [], "assumed": [] },
        "conflicts": [],
        "decisions": [],
    })
}

fn plain_work() -> PhaseScript {
    Arc::new(|phase, copy| {
        // As the skill does: only the tasks still open are worked on.
        if read(copy, &format!("{SPEC}/phase-{phase}.md")).contains("- [ ] **Task") {
            write(
                copy,
                &format!("src/part-{phase}.js"),
                &format!("export const part = {phase};\n"),
            );
        }
        // XSI's own files made during the phase (rule 13, a challenge).
        write(
            copy,
            "specs/_xsi/needs-version.json",
            &json!([{ "file": "README.md", "place": "the top", "what": format!("since, for part {phase}") }]).to_string(),
        );
        write(copy, &format!("specs/_xsi/choice-{phase}.json"), "{}");
        report(phase)
    })
}

/* --------------------------------------------------------- the build */

#[test]
fn a_two_phase_plan_is_built_reviewed_and_committed_with_no_window() {
    let _one = serial();
    let mut scene = Scene::new("two phases", 2, true);
    let base = scene.head();
    let result = scene.build(plain_work());
    let BuildResult::Finished { phases, warnings } = result else {
        panic!("the build did not finish: {result:?}");
    };
    assert!(warnings.is_empty());
    assert_eq!(
        phases.iter().map(|p| p.phase).collect::<Vec<_>>(),
        vec![1, 2]
    );

    // One commit per phase, on the branch, each with its phase's work and
    // never XSI's own folder.
    let made = scene.commits_since(&base);
    assert_eq!(made.len(), 2, "{made:?}");
    for (n, commit) in made.iter().enumerate() {
        let files = scene.files_in(commit);
        assert!(
            files.contains(&format!("src/part-{}.js", n + 1)),
            "{files:?}"
        );
        assert!(
            !files.iter().any(|f| f.starts_with("specs/_xsi/")),
            "{files:?}"
        );
        assert_eq!(phases[n].commit.as_deref(), Some(commit.as_str()));
    }
    // The documented plan went in with the first phase.
    assert!(scene
        .files_in(&made[0])
        .contains(&format!("{SPEC}/overview.md")));
    let record = &scene.record;
    assert_eq!(record.build.base.as_deref(), Some(base.as_str()));
    assert_eq!(record.build.first_commit.as_deref(), Some(made[0].as_str()));
    assert_eq!(record.build.last_commit.as_deref(), Some(made[1].as_str()));
    assert_eq!(record.commits, made);
    // The spec copy and run.json after the phases.
    let saved = record.dir(&scene.home).join("specs").join(FEATURE);
    assert!(read(&saved, "phase-2.md").contains("[x] **Task 2.1:**"));
    let back = RunRecord::load(&scene.home, "p", record.number)
        .unwrap()
        .unwrap();
    assert_eq!(back.build.phases.len(), 2);
    assert!(back.usage.contains_key("build-phase-1"));
    // The rules reach every phase in its first prompt.
    let prompts = scene.prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    for prompt in &prompts {
        assert!(
            prompt.contains("--fix smart") && prompt.contains("--guess"),
            "{prompt}"
        );
        assert!(prompt.contains("XSI started this phase"), "{prompt}");
    }
    // The loop's setup was never read or written.
    assert!(!world().console_home.join("loop-setup.json").exists());
    assert!(scene
        .copy
        .git(&["status", "--porcelain", "--", "src"])
        .is_empty());
}

#[test]
fn a_leftover_warning_goes_on_and_a_critical_fails_the_run() {
    let _one = serial();
    let mut scene = Scene::new("warning", 1, true);
    let result = scene.build(Arc::new(|phase, copy| {
        write(copy, "src/part.js", "export const part = 1;\n");
        let mut r = report(phase);
        r["review"]["left"]["warning"] = json!(1);
        r["review"]["unfixed"] = json!([{ "level": "warning", "title": "Close the file handle", "file": "src/part.js" }]);
        r
    }));
    let BuildResult::Finished { warnings, .. } = result else {
        panic!("a leftover Warning should go on: {result:?}");
    };
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0].phase, 1);
    assert!(warnings[0].text.contains("Close the file handle"));
    assert_eq!(scene.record.build.warnings, warnings);
    run_log::note_run(&scene.home, &scene.record).unwrap();
    let entry = run_log::load(&scene.home, "p").unwrap().entries[0].clone();
    assert_eq!(entry.warnings, 1);
    assert_eq!(entry.check_this, 1);

    let mut scene = Scene::new("critical", 1, true);
    let base = scene.head();
    let result = scene.build(Arc::new(|phase, copy| {
        write(copy, "src/part.js", "export const part = 1;\n");
        let mut r = report(phase);
        r["result"] = json!("failed");
        r["reason"] = json!("findings");
        r["nextStep"] = json!("Fix the save in src/part.js");
        r["review"]["left"]["critical"] = json!(1);
        r["review"]["unfixed"] = json!([{ "level": "critical", "title": "Notes are lost on save", "file": "src/part.js" }]);
        r
    }));
    match result {
        BuildResult::Stopped {
            cause,
            phase,
            again,
            line,
        } => {
            assert_eq!(cause, "critical", "{line}");
            assert_eq!(phase, 1);
            assert!(!again);
            assert!(line.contains("Notes are lost on save"), "{line}");
        }
        other => panic!("a Critical must fail the run: {other:?}"),
    }
    assert!(scene.commits_since(&base).is_empty());
}

#[test]
fn an_off_limits_change_is_stopped_by_the_quick_check() {
    let _one = serial();
    let mut scene = Scene::new("off limits", 1, true);
    let base = scene.head();
    let result = scene.build(Arc::new(|phase, copy| {
        write(copy, "secret/key.txt", "the key\n");
        report(phase)
    }));
    match result {
        BuildResult::Stopped {
            cause,
            phase,
            again,
            ..
        } => {
            assert_eq!(cause, "quick-check");
            assert_eq!(phase, 1);
            assert!(again, "a phase the check stopped goes back for another try");
        }
        other => panic!("the quick check should stop it: {other:?}"),
    }
    assert!(scene.commits_since(&base).is_empty());
    let _ = &scene.door;
}

#[test]
fn a_board_changed_in_a_phase_is_put_back_noted_and_never_committed() {
    let _one = serial();
    let mut scene = Scene::new("boards in a phase", 2, true);
    const BOARD: &str = ".plan2code/boards/design.canvas";
    write(&scene.copy.dir, BOARD, "as it was\n");
    scene.copy.git(&["add", "--", BOARD]);
    scene.copy.git(&["commit", "-q", "-m", "A kept board"]);
    let base = scene.head();
    let plain = plain_work();
    let result = scene.build(Arc::new(move |phase, copy| {
        write(copy, BOARD, &format!("changed in phase {phase}\n"));
        write(copy, ".plan2code/boards/new.canvas", "new\n");
        plain(phase, copy)
    }));
    assert!(matches!(result, BuildResult::Finished { .. }), "{result:?}");
    let commits = scene.commits_since(&base);
    assert_eq!(commits.len(), 2);
    for commit in &commits {
        let files = scene.files_in(commit);
        assert!(!files.iter().any(|f| f.contains("boards/")), "{files:?}");
    }
    assert_eq!(read(&scene.copy.dir, BOARD), "as it was\n");
    assert!(!scene.copy.dir.join(".plan2code/boards/new.canvas").exists());
    let line = "XSI left out changes to 2 canvas boards (design.canvas, new.canvas): boards are not changed in a run.";
    assert_eq!(
        scene.record.notes.iter().filter(|n| *n == line).count(),
        1,
        "{:?}",
        scene.record.notes
    );
}

#[test]
fn the_builds_agents_are_kept_from_pushing() {
    let _one = serial();
    let mut scene = Scene::new("no push", 1, true);
    let server = git_fixture::server("no push");
    let address = server.to_string_lossy().replace('\\', "/");
    scene.copy.git(&["remote", "add", "origin", &address]);
    let names: Vec<String> = safe_env(&scene.copy.dir)
        .unwrap()
        .into_iter()
        .map(|(name, _)| name)
        .filter(|name| name.starts_with("GIT_"))
        .collect();
    assert!(names.contains(&"GIT_CONFIG_COUNT".to_string()), "{names:?}");
    // What the agent's own process has, read from its terminal.
    let had: Arc<Mutex<BTreeMap<String, String>>> = Arc::default();
    let seen = Arc::clone(&had);
    let work = scene.pretend(plain_work());
    let on_agent: OnAgent = Arc::new(move |agent: PhaseAgent| {
        for name in &names {
            let deadline = Instant::now() + Duration::from_secs(30);
            let start = format!("ENV {name}=");
            agent.input(format!("ENV {name}\r").as_bytes());
            while Instant::now() < deadline {
                let text = agent.screen.spaced_tail();
                let value = text
                    .split(&start)
                    .nth(1)
                    .and_then(|rest| rest.lines().next())
                    .map(|line| line.trim().to_string());
                if let Some(value) = value {
                    seen.lock().unwrap().insert(name.clone(), value);
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        work(agent);
    });
    let result = scene.build_with(on_agent);
    assert!(matches!(result, BuildResult::Finished { .. }), "{result:?}");
    let had = had.lock().unwrap().clone();
    assert_eq!(
        had.get("GIT_TERMINAL_PROMPT").map(String::as_str),
        Some("0")
    );

    // A push with exactly those settings never arrives; without them it does.
    let push = |env: &BTreeMap<String, String>, to: &str| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(&scene.copy.dir)
            .args(["push", "-q", to, "HEAD:refs/heads/got-out"])
            .envs(env)
            .output()
            .unwrap()
            .status
            .success()
    };
    for to in ["origin", address.as_str()] {
        assert!(!push(&had, to), "the agent could push to {to}: {had:?}");
    }
    assert_eq!(git_fixture::git(&server, &["for-each-ref"]), "");
    assert!(push(&BTreeMap::new(), "origin"), "the server takes pushes");
}

#[test]
fn a_test_that_fails_after_phase_1_passes_after_phase_2() {
    let _one = serial();
    let mut scene = Scene::new("open failure", 2, true);
    let seen_file: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&seen_file);
    let result = scene.build(Arc::new(move |phase, copy| {
        seen.lock().unwrap().push(read(copy, OPEN_FAILURES));
        write(copy, &format!("src/part-{phase}.js"), "export const x = 1;\n");
        let mut r = report(phase);
        if phase == 1 {
            // Expected to fail until Phase 2, so the loop goes on.
            r["tests"] = json!({ "ran": true, "passed": false, "summary": "1 fails", "failing": ["share works"], "expectedFailures": ["share works"] });
        }
        r
    }));
    assert!(matches!(result, BuildResult::Finished { .. }), "{result:?}");
    let seen = seen_file.lock().unwrap().clone();
    assert!(seen[0].contains("None"), "{}", seen[0]);
    assert!(seen[1].contains("- share works"), "{}", seen[1]);
    let prompts = scene.prompts.lock().unwrap().clone();
    assert!(!prompts[0].contains(OPEN_FAILURES), "{}", prompts[0]);
    assert!(prompts[1].contains(OPEN_FAILURES), "{}", prompts[1]);
    // Passing after Phase 2: nothing carried.
    assert!(scene.record.build.open_failures.is_empty());
    assert!(read(&scene.copy.dir, OPEN_FAILURES).contains("None"));
}

#[test]
fn a_phase_after_which_the_project_no_longer_builds_goes_back() {
    let _one = serial();
    let mut scene = Scene::new("no build", 2, true);
    let result = scene.build(Arc::new(|phase, copy| {
        write(copy, "src/part.js", "export const x = ;\n");
        let mut r = report(phase);
        r["tests"] = json!({ "ran": true, "passed": false, "summary": "does not build", "failing": [NOT_BUILT], "expectedFailures": [NOT_BUILT] });
        r
    }));
    match result {
        BuildResult::Stopped {
            cause,
            phase,
            again,
            ..
        } => {
            assert_eq!(cause, "does-not-build");
            assert_eq!(phase, 1);
            assert!(again);
        }
        other => panic!("{other:?}"),
    }
    // Phase 2 never started.
    assert_eq!(scene.prompts.lock().unwrap().len(), 1);
}

#[test]
fn a_phase_committed_on_another_branch_is_not_built_and_its_spec_is_not_kept() {
    let _one = serial();
    let mut scene = Scene::new("other branch", 2, true);
    let base = scene.head();
    let result = scene.build(Arc::new(|phase, copy| {
        write(copy, &format!("src/part-{phase}.js"), "1\n");
        if phase == 2 {
            // Switched after the quick check, as a hook or a program left
            // running can: the commit lands on the other branch.
            git_fixture::git(copy, &["branch", "feature/mine"]);
            write(
                copy,
                ".git/hooks/pre-commit",
                "#!/bin/sh\ngit symbolic-ref HEAD refs/heads/feature/mine\n",
            );
            write(
                copy,
                ".git/hooks/post-commit",
                &format!("#!/bin/sh\necho \"not the run's\" > {SPEC}/overview.md\n"),
            );
            #[cfg(unix)]
            for hook in ["pre-commit", "post-commit"] {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(
                    copy.join(".git/hooks").join(hook),
                    std::fs::Permissions::from_mode(0o755),
                )
                .unwrap();
            }
        }
        report(phase)
    }));
    let BuildResult::Stopped { cause, again, .. } = result else {
        panic!("{result:?}");
    };
    assert_eq!(cause, "not-on-branch");
    assert!(again);
    let record = &scene.record;
    let built: Vec<u32> = record.build.phases.iter().map(|p| p.phase).collect();
    assert_eq!(built, [1], "Phase 2 goes again");
    let on_branch = scene.copy.git(&["rev-parse", "XSI"]);
    assert_eq!(record.branch_at.as_deref(), Some(on_branch.as_str()));
    assert_ne!(on_branch, base);
    assert_eq!(record.commits, [on_branch]);
    let saved = record.dir(&scene.home).join("specs").join(FEATURE);
    assert!(!read(&saved, "overview.md").contains("not the run's"));
}

#[test]
fn two_runs_at_once_keep_both_entries_in_the_loop_report() {
    let _one = serial();
    let failing: PhaseScript = Arc::new(|phase, copy| {
        write(copy, "src/part.js", "export const x = 1;\n");
        let mut r = report(phase);
        r["result"] = json!("failed");
        r["reason"] = json!("tests");
        r["nextStep"] = json!("Run node check.cjs");
        r["tests"] = json!({ "ran": true, "passed": false, "summary": "1 fails", "failing": ["notes save"], "expectedFailures": [] });
        r
    });
    let mut a = Scene::new("at once a", 1, true);
    let mut b = Scene::new("at once b", 1, true);
    let (copy_a, copy_b) = (a.copy.dir.clone(), b.copy.dir.clone());
    let (fa, fb) = (Arc::clone(&failing), Arc::clone(&failing));
    let (ra, rb) = std::thread::scope(|s| {
        let one = s.spawn(move || a.build(fa));
        // Terminals open one after the other (macOS openpty).
        std::thread::sleep(Duration::from_secs(1));
        let two = s.spawn(move || b.build(fb));
        (one.join().unwrap(), two.join().unwrap())
    });
    for result in [&ra, &rb] {
        assert!(
            matches!(result, BuildResult::Stopped { cause, .. } if cause == "refused"),
            "{result:?}"
        );
    }
    // The stop saves its entry just after it ends: wait for both.
    let home = &world().console_home;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let both = [&copy_a, &copy_b]
            .iter()
            .all(|copy| loop_report::load(home, copy, SPEC).is_some_and(|r| !r.entries.is_empty()));
        if both {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "both entries never showed in loop-reports.json"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

/* ------------------------------------------- after the build: pretend */

type Act = Arc<dyn Fn(&StepJob) -> StepEnd + Send + Sync>;

struct Steps {
    tool: PathBuf,
    acts: Mutex<BTreeMap<String, Act>>,
    jobs: Mutex<Vec<StepJob>>,
}

impl Steps {
    fn new(tool: PathBuf) -> Arc<Steps> {
        Arc::new(Steps {
            tool,
            acts: Mutex::new(BTreeMap::new()),
            jobs: Mutex::new(Vec::new()),
        })
    }

    fn on(&self, name: &str, act: Act) {
        self.acts.lock().unwrap().insert(name.to_string(), act);
    }

    fn names(&self) -> Vec<String> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .map(|j| j.name.clone())
            .collect()
    }
}

impl StepAgent for Steps {
    fn tool(&self) -> PathBuf {
        self.tool.clone()
    }

    fn run(&self, job: &StepJob) -> StepEnd {
        self.jobs.lock().unwrap().push(job.clone());
        let act = self.acts.lock().unwrap().get(&job.name).cloned();
        match act {
            Some(act) => act(job),
            None => StepEnd::of(Outcome::Crashed(format!("nothing for {}", job.name))),
        }
    }
}

/// A built copy: the plan and two phases committed as the loop would.
fn built(scene: &mut Scene) {
    let base = scene.head();
    scene.record.build.base = Some(base);
    write(
        &scene.copy.dir,
        "src/share.js",
        "export const share = () => 'link';\n",
    );
    let overview = read(&scene.copy.dir, &format!("{SPEC}/overview.md")).replace("- [ ]", "- [x]");
    write(&scene.copy.dir, &format!("{SPEC}/overview.md"), &overview);
    for n in 1..=2 {
        let file = format!("{SPEC}/phase-{n}.md");
        let text = read(&scene.copy.dir, &file).replace("- [ ] **Task", "- [x] **Task");
        write(&scene.copy.dir, &file, &text);
    }
    scene.copy.git(&["add", "--", "src", "specs/share-notes"]);
    scene.copy.git(&["commit", "-q", "-m", "Build sharing"]);
    let head = scene.head();
    scene.record.commits.push(head);
}

fn drive<'a>(scene: &'a mut Scene, agent: Arc<Steps>) -> Drive<'a> {
    let agent: Arc<dyn StepAgent> = agent;
    Drive {
        home: &scene.home,
        record: &mut scene.record,
        copy: &scene.copy.dir,
        agent,
        skills: &world().skills,
        models: &scene.models,
        desk: None,
        step_limit: Duration::from_secs(60),
        challenge_limit: Duration::from_secs(30),
        outside_seen: None,
        announce: None,
    }
}

fn main_passes() -> CheckResult {
    CheckResult {
        built: true,
        ..CheckResult::default()
    }
}

fn done() -> StepEnd {
    StepEnd::of(Outcome::Done)
}

#[test]
fn a_new_failure_after_the_build_is_fixed_and_committed_or_fails_the_run() {
    let _one = serial();
    // Fixed: one fresh agent, then XSI's commit of the fix.
    let mut scene = Scene::new("fixed at the end", 2, true);
    built(&mut scene);
    write(&scene.copy.dir, "results.json", &results(&["share works"]));
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on(
        "checks",
        Arc::new(|job: &StepJob| {
            assert!(job.prompt.contains("- share works"), "{}", job.prompt);
            assert!(job.prompt.contains("Never weaken"), "{}", job.prompt);
            write(&job.folder, "results.json", &results(&[]));
            write(
                &job.folder,
                "src/share.js",
                "export const share = () => 'a link';\n",
            );
            done()
        }),
    );
    let before = scene.head();
    let after = drive(&mut scene, Arc::clone(&steps))
        .check_after_build(&main_passes())
        .unwrap()
        .unwrap();
    let AfterChecks::Fixed {
        commit: Some(commit),
    } = after
    else {
        panic!("{after:?}");
    };
    assert_ne!(commit, before);
    assert_eq!(scene.head(), commit);
    let message = scene.copy.git(&["log", "-1", "--format=%B"]);
    assert!(
        message.starts_with("Make the checks pass again"),
        "{message}"
    );
    assert!(message.contains(&format!("Built by XSI, run {}", scene.record.number)));
    let files = scene.files_in(&commit);
    assert!(files.contains(&"src/share.js".to_string()), "{files:?}");
    assert!(!files.iter().any(|f| f.starts_with("specs")), "{files:?}");
    assert_eq!(steps.names(), vec!["checks".to_string()]);

    // Remains: the run fails, naming it.
    let mut scene = Scene::new("left at the end", 2, true);
    built(&mut scene);
    write(&scene.copy.dir, "results.json", &results(&["share works"]));
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on("checks", Arc::new(|_job: &StepJob| done()));
    let before = scene.head();
    let ended = drive(&mut scene, steps)
        .check_after_build(&main_passes())
        .unwrap()
        .unwrap_err();
    // A failed try of the step: the retry rules decide what follows.
    assert_eq!(ended.step, Step::Checks);
    assert!(ended.words().contains("share works"), "{}", ended.words());
    assert_eq!(
        scene.record.build.failures_left,
        vec!["share works".to_string()]
    );
    assert_eq!(scene.head(), before);

    // Nothing new failing: no agent at all.
    let mut scene = Scene::new("nothing at the end", 2, true);
    built(&mut scene);
    let steps = Steps::new(scene.ctx.tool.clone());
    let after = drive(&mut scene, Arc::clone(&steps))
        .check_after_build(&main_passes())
        .unwrap()
        .unwrap();
    assert_eq!(after, AfterChecks::Passed);
    assert!(steps.names().is_empty());
}

#[test]
fn a_fix_of_the_checks_commits_no_board_and_says_so() {
    let _one = serial();
    let mut scene = Scene::new("fix a board", 2, true);
    built(&mut scene);
    write(&scene.copy.dir, "results.json", &results(&["share works"]));
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on(
        "checks",
        Arc::new(|job: &StepJob| {
            write(&job.folder, "results.json", &results(&[]));
            write(&job.folder, "src/fix.js", "export const fixed = true;\n");
            write(&job.folder, ".plan2code/boards/map.canvas", "new\n");
            done()
        }),
    );
    let after = drive(&mut scene, steps)
        .check_after_build(&main_passes())
        .unwrap()
        .unwrap();
    let AfterChecks::Fixed {
        commit: Some(commit),
    } = after
    else {
        panic!("{after:?}");
    };
    let files = scene.files_in(&commit);
    assert!(!files.iter().any(|f| f.contains("boards/")), "{files:?}");
    assert!(scene
        .record
        .notes
        .iter()
        .any(|n| n.contains("1 canvas board (map.canvas)")));
}

#[test]
fn a_fix_of_the_checks_that_breaks_a_rule_is_not_committed() {
    let _one = serial();
    let mut scene = Scene::new("fix off limits", 2, true);
    built(&mut scene);
    write(&scene.copy.dir, "results.json", &results(&["share works"]));
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on(
        "checks",
        Arc::new(|job: &StepJob| {
            write(&job.folder, "results.json", &results(&[]));
            write(&job.folder, "secret/key.txt", "the key\n");
            done()
        }),
    );
    let before = scene.head();
    let ended = drive(&mut scene, steps)
        .check_after_build(&main_passes())
        .unwrap()
        .unwrap_err();
    assert!(matches!(ended.tried, Tried::RuleBroken(_)), "{ended:?}");
    assert!(
        ended.words().contains("secret/key.txt"),
        "{}",
        ended.words()
    );
    assert_eq!(scene.head(), before);
    assert!(!scene.record.done.contains(&Step::Checks), "it goes again");
}

#[test]
fn a_last_commit_that_breaks_a_rule_is_not_made() {
    let _one = serial();
    let mut scene = Scene::new("last off limits", 2, true);
    built(&mut scene);
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on("finalize", finalize_act(good_summary()));
    drive(&mut scene, Arc::clone(&steps))
        .finalize()
        .unwrap()
        .unwrap();
    // Left in the copy after Finalize's own check.
    write(&scene.copy.dir, "secret/key.txt", "the key\n");
    let before = scene.head();
    let ended = drive(&mut scene, steps).last_commit().unwrap().unwrap_err();
    assert!(matches!(ended.tried, Tried::RuleBroken(_)), "{ended:?}");
    assert!(
        ended.words().contains("secret/key.txt"),
        "{}",
        ended.words()
    );
    assert_eq!(scene.head(), before);
    assert!(scene.record.build.final_commit.is_none());
}

/// The commit of a fix leaves out `specs`, and a project may ignore that
/// whole folder: git would refuse the exclude, so it is not asked for.
#[test]
fn a_fix_after_the_build_is_committed_in_a_project_that_ignores_its_specs() {
    let _one = serial();
    let mut scene = Scene::new("ignored specs fix", 2, true);
    write(&scene.copy.dir, ".gitignore", "specs/\n");
    scene.copy.git(&["add", "--", ".gitignore"]);
    scene.copy.git(&["commit", "-q", "-m", "Ignore the specs"]);
    let base = scene.head();
    scene.record.build.base = Some(base);
    write(
        &scene.copy.dir,
        "src/share.js",
        "export const share = () => 'link';\n",
    );
    scene.copy.git(&["add", "--", "src"]);
    scene.copy.git(&["commit", "-q", "-m", "Build sharing"]);
    let head = scene.head();
    scene.record.commits.push(head);
    write(&scene.copy.dir, "results.json", &results(&["share works"]));
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on(
        "checks",
        Arc::new(|job: &StepJob| {
            write(&job.folder, "results.json", &results(&[]));
            write(
                &job.folder,
                "src/share.js",
                "export const share = () => 'a link';\n",
            );
            done()
        }),
    );
    let after = drive(&mut scene, steps)
        .check_after_build(&main_passes())
        .unwrap()
        .unwrap();
    let AfterChecks::Fixed {
        commit: Some(commit),
    } = after
    else {
        panic!("{after:?}");
    };
    let files = scene.files_in(&commit);
    assert!(files.contains(&"src/share.js".to_string()), "{files:?}");
    assert!(!files.iter().any(|f| f.starts_with("specs")), "{files:?}");
}

/// What Finalize leaves: the spec archived with its summary, the summary
/// file, and a version bump and a changelog line it should not have made.
fn finalize_act(summary: Value) -> Act {
    Arc::new(move |job: &StepJob| {
        assert!(
            job.prompt
                .contains("/plan2code-4-finalize specs/share-notes/overview.md"),
            "{}",
            job.prompt
        );
        let copy = &job.folder;
        let from = copy.join(SPEC);
        let to = copy.join(ARCHIVE_DIR).join(FEATURE);
        std::fs::create_dir_all(to.parent().unwrap()).unwrap();
        std::fs::rename(&from, &to).unwrap();
        let mut overview = std::fs::read_to_string(to.join("overview.md")).unwrap();
        overview.push_str("\n## Completion Summary\n\nNotes can be shared by link.\n");
        std::fs::write(to.join("overview.md"), overview).unwrap();
        write(
            copy,
            "docs/sharing.md",
            "# Sharing\n\nShare a note by link.\n",
        );
        write(
            copy,
            "package.json",
            "{\n  \"name\": \"notes\",\n  \"version\": \"1.1.0\"\n}\n",
        );
        write(
            copy,
            "CHANGELOG.md",
            "# Changelog\n\n## 1.1.0\n\n- Share notes.\n\n## 1.0.0\n\n- First.\n",
        );
        write(copy, SUMMARY_JSON, &summary.to_string());
        done()
    })
}

fn good_summary() -> Value {
    json!({
        "summary": "Notes can now be shared by a link. The link opens the note for anyone who has it.",
        "changelog": ["Share a note by link."],
        "breaks": false,
        "versionPlaces": [{ "file": "docs/sharing.md", "place": "the first line", "what": "since version" }]
    })
}

#[test]
fn the_summary_keeps_the_account_and_groups_and_an_old_one_still_finishes() {
    let _one = serial();
    let mut scene = Scene::new("finalize account", 2, true);
    built(&mut scene);
    let mut full = good_summary();
    full["different"] = json!("Notes can be shared by a link.");
    full["whereToLook"] = json!("Open a note and press Share.");
    full["groups"] = json!([
        { "name": "Sharing", "line": "Links open a note. Nothing else.", "files": ["docs/sharing.md", " "] },
        { "name": "", "line": "No name.", "files": ["x.rs"] }
    ]);
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on("finalize", finalize_act(full));
    let summary = drive(&mut scene, Arc::clone(&steps))
        .finalize()
        .unwrap()
        .unwrap();
    assert_eq!(summary.different, "Notes can be shared by a link.");
    assert_eq!(summary.where_to_look, "Open a note and press Share.");
    assert_eq!(summary.groups.len(), 1);
    assert_eq!(summary.groups[0].line, "Links open a note.");
    assert_eq!(summary.groups[0].files, vec!["docs/sharing.md".to_string()]);
    let kept = scene.record.summary.clone().unwrap();
    assert_eq!(kept.groups, summary.groups);

    let mut old = Scene::new("finalize old shape", 2, true);
    built(&mut old);
    let steps = Steps::new(old.ctx.tool.clone());
    steps.on("finalize", finalize_act(good_summary()));
    let summary = drive(&mut old, Arc::clone(&steps))
        .finalize()
        .unwrap()
        .unwrap();
    assert!(summary.different.is_empty() && summary.groups.is_empty());
}

#[test]
fn finalize_and_the_last_commit_put_back_a_version_bump() {
    let _one = serial();
    let mut scene = Scene::new("finalize", 2, true);
    built(&mut scene);
    write(
        &scene.copy.dir,
        &format!("{SPEC}/ANSWERS.md"),
        "# Answers\n\n## Choices\n\n| Step | Question | Answer | Why | Check this |\n| --- | --- | --- | --- | --- |\n| plan | How long does a link last? | a week | short is safer | hard to undo, not challenged |\n",
    );
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on("finalize", finalize_act(good_summary()));
    let before = scene.head();
    let summary = drive(&mut scene, Arc::clone(&steps))
        .finalize()
        .unwrap()
        .unwrap();
    assert!(summary.summary.starts_with("Notes can now be shared"));
    assert_eq!(summary.changelog, vec!["Share a note by link.".to_string()]);
    assert_eq!(
        scene.record.build.archived.as_deref(),
        Some(format!("{ARCHIVE_DIR}/{FEATURE}").as_str())
    );
    assert!(scene
        .record
        .needs_version
        .iter()
        .any(|p| p.file == "docs/sharing.md"));
    // The answers are read from the archive: the marked choice stays.
    assert!(
        scene
            .record
            .marks
            .iter()
            .any(|m| m.question == "How long does a link last?"),
        "{:?}",
        scene.record.marks
    );
    let answers = read(&scene.record.dir(&scene.home), "answers.md");
    assert!(answers.contains("How long does a link last?"), "{answers}");
    // The saved copy follows the spec to its archive.
    let saved = scene.record.dir(&scene.home).join("specs").join(FEATURE);
    assert!(read(&saved, "overview.md").contains("## Completion Summary"));

    let commit = drive(&mut scene, Arc::clone(&steps))
        .last_commit()
        .unwrap()
        .unwrap();
    assert_eq!(scene.head(), commit);
    assert_eq!(scene.commits_since(&before), vec![commit.clone()]);
    let message = scene.copy.git(&["log", "-1", "--format=%B"]);
    assert!(message.starts_with(IDEA), "{message}");
    assert!(
        message.contains("Notes can now be shared by a link."),
        "{message}"
    );
    assert!(message.contains(&format!("Goal: {GOAL}")), "{message}");
    assert!(message.contains(&format!("Built by XSI, run {}", scene.record.number)));
    // The version and the changelog went back; the rest of Finalize's work went in.
    let files = scene.files_in(&commit);
    assert!(files.contains(&"docs/sharing.md".to_string()), "{files:?}");
    assert!(!files.contains(&"package.json".to_string()), "{files:?}");
    assert!(!files.contains(&"CHANGELOG.md".to_string()), "{files:?}");
    assert!(
        !files.iter().any(|f| f.starts_with("specs/_xsi/")),
        "{files:?}"
    );
    assert!(read(&scene.copy.dir, "package.json").contains("1.0.0"));
    assert_eq!(
        scene.record.build.final_commit.as_deref(),
        Some(commit.as_str())
    );

    // The run ends finished: its log entry has the summary.
    scene
        .record
        .end(
            &scene.home,
            EndKind::Finished,
            "Every step finished",
            chrono::Utc::now(),
        )
        .unwrap();
    let entry = run_log::load(&scene.home, "p").unwrap().entries[0].clone();
    assert_eq!(entry.ending, Some(EndKind::Finished));
    assert!(entry
        .summary
        .unwrap()
        .starts_with("Notes can now be shared"));
    assert!(entry.steps.iter().any(|s| s.step == "finalize"));
}

#[test]
fn the_commit_line_follows_the_switch_and_an_empty_last_commit_is_made() {
    let _one = serial();
    let mut scene = Scene::new("no line", 2, false);
    built(&mut scene);
    scene.record.summary = Some(plan2code_xsi_lib::run::record::RunSummary {
        summary: "Notes can be shared.".into(),
        ..Default::default()
    });
    let steps = Steps::new(scene.ctx.tool.clone());
    let before = scene.head();
    // Nothing left to commit: the commit is made anyway, empty.
    let commit = drive(&mut scene, steps).last_commit().unwrap().unwrap();
    assert_ne!(commit, before);
    assert!(scene.files_in(&commit).is_empty());
    let message = scene.copy.git(&["log", "-1", "--format=%B"]);
    assert!(message.contains("Notes can be shared."), "{message}");
    assert!(!message.contains("Built by XSI"), "{message}");
}

/// A project may ignore `specs/`. Git refuses an add whose exclude names an
/// ignored path, so XSI's own folder is left out of the add only when git
/// would take it. Git for Windows also turns `core.autocrlf` on for everyone,
/// and its warning was the only reason the failed run gave.
#[test]
fn the_last_commit_is_made_in_a_project_that_ignores_its_specs() {
    let _one = serial();
    let mut scene = Scene::new("ignored specs", 2, true);
    built(&mut scene);
    write(&scene.copy.dir, ".gitignore", "specs/_xsi/\n");
    scene.copy.git(&["add", "--", ".gitignore"]);
    scene
        .copy
        .git(&["commit", "-q", "-m", "Ignore XSI's folder"]);
    write(&scene.copy.dir, "specs/_xsi/idea.md", "# The idea\n");
    scene.copy.git(&["config", "core.autocrlf", "true"]);
    let steps = Steps::new(scene.ctx.tool.clone());
    let finalize = finalize_act(good_summary());
    steps.on(
        "finalize",
        Arc::new(move |job: &StepJob| {
            write(
                &job.folder,
                "src/share.js",
                "export const share = () => 'a link';\n",
            );
            finalize(job)
        }),
    );
    let before = scene.head();
    drive(&mut scene, Arc::clone(&steps))
        .finalize()
        .unwrap()
        .unwrap();
    let commit = drive(&mut scene, steps).last_commit().unwrap().unwrap();
    assert_eq!(scene.commits_since(&before), vec![commit.clone()]);
    let files = scene.files_in(&commit);
    assert!(files.contains(&"src/share.js".to_string()), "{files:?}");
    assert!(!files.contains(&"package.json".to_string()), "{files:?}");
}

#[test]
fn a_summary_that_is_too_long_is_refused_once_then_cut() {
    let _one = serial();
    let mut scene = Scene::new("long summary", 2, true);
    built(&mut scene);
    let steps = Steps::new(scene.ctx.tool.clone());
    let long = json!({
        "summary": "One. Two. Three. Four. Five.",
        "changelog": ["A.", "B.", "C.", "D."],
        "breaks": false
    });
    steps.on("finalize", finalize_act(long));
    // The second ask changes nothing.
    steps.on(
        "finalize-summary",
        Arc::new(|job: &StepJob| {
            assert!(job.prompt.contains("sentences"), "{}", job.prompt);
            done()
        }),
    );
    let summary = drive(&mut scene, Arc::clone(&steps))
        .finalize()
        .unwrap()
        .unwrap();
    assert_eq!(summary.summary, "One. Two. Three.");
    assert_eq!(summary.changelog.len(), 3);
    assert_eq!(
        steps.names(),
        vec!["finalize".to_string(), "finalize-summary".to_string()]
    );
    assert!(scene
        .record
        .notes
        .iter()
        .any(|n| n.contains("refused once")));
    // The second ask is a try of the step like any other.
    assert_eq!(scene.record.tries_of(Step::Finalize), 2);
    let tries = scene
        .record
        .steps
        .iter()
        .filter(|t| t.step == Some(Step::Finalize) && t.ended.is_some())
        .count();
    assert_eq!(tries, 2);
}

#[test]
fn finalize_that_leaves_the_spec_in_place_is_not_done() {
    let _one = serial();
    let mut scene = Scene::new("not archived", 2, true);
    built(&mut scene);
    let steps = Steps::new(scene.ctx.tool.clone());
    steps.on(
        "finalize",
        Arc::new(|job: &StepJob| {
            write(&job.folder, SUMMARY_JSON, &good_summary().to_string());
            done()
        }),
    );
    let ended = drive(&mut scene, steps).finalize().unwrap().unwrap_err();
    assert_eq!(ended.step, Step::Finalize);
    assert!(
        ended.words().contains("was not archived"),
        "{}",
        ended.words()
    );
}

/* -------------------------------------------------------------- the log */

#[test]
fn the_log_has_an_entry_for_a_finished_a_failed_and_a_crashed_run() {
    let _one = serial();
    let home = git_fixture::folder("log home");
    let settings = ProjectSettings {
        agent: "fake".into(),
        ..ProjectSettings::default()
    };
    let now = chrono::Utc::now();
    // Finished.
    let mut one = RunRecord::start(&home, "p", &settings, now).unwrap();
    one.idea = Some(IDEA.into());
    one.begin(&home, Step::Build, now).unwrap();
    one.finish(&home, Step::Build, "done", true, None, now)
        .unwrap();
    one.end(&home, EndKind::Finished, "Every step finished", now)
        .unwrap();
    // Failed.
    let mut two = RunRecord::start(&home, "p", &settings, now).unwrap();
    two.begin(&home, Step::Plan, now).unwrap();
    two.end(
        &home,
        EndKind::BrokePartway,
        "The plan step did not finish",
        now,
    )
    .unwrap();
    // Crashed: started, in the build, never ended (the program was killed).
    let mut three = RunRecord::start(&home, "p", &settings, now).unwrap();
    three.begin(&home, Step::Build, now).unwrap();
    drop(three);

    let log = run_log::load(&home, "p").unwrap();
    let got: Vec<(u32, Option<EndKind>, Option<Step>)> = log
        .entries
        .iter()
        .map(|e| (e.run, e.ending, e.step))
        .collect();
    assert_eq!(
        got,
        vec![
            (1, Some(EndKind::Finished), Some(Step::Build)),
            (2, Some(EndKind::BrokePartway), Some(Step::Plan)),
            (3, None, Some(Step::Build)),
        ]
    );
    let text = run_log::markdown("p", &log);
    assert!(text.contains("## Run 3"), "{text}");
    assert!(text.contains("Going, or cut off before it ended"), "{text}");
    assert!(text.contains("The plan step did not finish"), "{text}");
}

/// Stop pressed while phase `at` of `phases` is being committed, then the run
/// carried on as the scheduler does: the branch back where the last noted
/// phase left it, the saved spec put back, the build from the first phase not
/// noted.
fn stopped_during_a_commit(tag: &str, phases: u32, at: u32) {
    let _one = serial();
    let mut scene = Scene::new(tag, phases, true);
    let base = scene.head();
    let hooks = scene.copy.git(&["rev-parse", "--git-path", "hooks"]);
    let mark = scene.home.join("committing");
    let shown = mark.to_string_lossy().replace('\\', "/");
    write(
        &scene.copy.dir.join(hooks),
        "pre-commit",
        &format!("#!/bin/sh\nif [ -f src/part-{at}.js ] && [ ! -f '{shown}' ]; then touch '{shown}'; sleep 3; fi\nexit 0\n"),
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let hook = scene.copy.dir.join(".git/hooks/pre-commit");
        std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let halt = Arc::new(AtomicBool::new(false));
    let press = Arc::clone(&halt);
    std::thread::spawn(move || {
        let end = Instant::now() + Duration::from_secs(90);
        while !mark.exists() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
        }
        press.store(true, Ordering::SeqCst);
    });
    let on = scene.pretend(plain_work());
    let first = scene.build_from(on, 1, Some(halt), Unattended::default());
    assert!(
        matches!(&first, BuildResult::Stopped { cause, .. } if cause == "halted"),
        "{first:?}"
    );
    let noted = |s: &Scene| -> Vec<u32> { s.record.build.phases.iter().map(|p| p.phase).collect() };
    assert_eq!(noted(&scene), (1..=at).collect::<Vec<_>>());

    let back = scene.record.branch_at.clone().unwrap();
    assert_eq!(back, scene.head(), "nothing to take off the branch");
    scene.copy.git(&["reset", "--hard", "-q", &back]);
    scene.copy.git(&["clean", "-ffdq"]);
    let dir = scene.record.dir(&scene.home);
    restore_spec_copy(&dir, &scene.copy.dir, Some(FEATURE), false).unwrap();
    let on = scene.pretend(plain_work());
    let again = scene.build_from(on, at + 1, None, Unattended::default());
    assert!(matches!(again, BuildResult::Finished { .. }), "{again:?}");
    assert_eq!(noted(&scene), (1..=phases).collect::<Vec<_>>());
    assert_eq!(scene.commits_since(&base).len(), phases as usize);
    for n in 1..=phases {
        assert!(scene.copy.dir.join(format!("src/part-{n}.js")).is_file());
    }
}

#[test]
fn a_phase_committed_while_the_run_is_stopped_is_noted_and_the_next_one_follows() {
    stopped_during_a_commit("stop in commit", 3, 2);
}

#[test]
fn a_run_stopped_in_its_last_commit_carries_on_as_built() {
    stopped_during_a_commit("stop in last commit", 2, 2);
}

#[test]
fn a_phase_marked_done_that_the_run_never_noted_is_built() {
    let _one = serial();
    let mut scene = Scene::new("ticked unnoted", 2, true);
    let base = scene.head();
    let first = scene.build(plain_work());
    assert!(matches!(first, BuildResult::Finished { .. }), "{first:?}");
    // As a crash between the spec's copy and the run's file leaves it.
    let one = scene.record.build.phases[0].commit.clone().unwrap();
    scene.record.build.phases.truncate(1);
    scene.record.branch_at = Some(one.clone());
    scene.copy.git(&["reset", "--hard", "-q", &one]);
    let dir = scene.record.dir(&scene.home);
    restore_spec_copy(&dir, &scene.copy.dir, Some(FEATURE), false).unwrap();
    assert!(!scene.copy.dir.join("src/part-2.js").exists());
    let on = scene.pretend(plain_work());
    let again = scene.build_from(on, 2, None, Unattended::default());
    assert!(matches!(again, BuildResult::Finished { .. }), "{again:?}");
    assert!(scene.copy.dir.join("src/part-2.js").is_file());
    assert_eq!(scene.commits_since(&base).len(), 2);
    assert!(scene
        .record
        .notes
        .iter()
        .any(|n| n.starts_with("Phase 2 was marked done")));
}

/// A build whose agent shows limit words: it draws on when `busy`, as an
/// agent at work does, and is quiet otherwise.
fn shows_limit_words(tag: &str, busy: bool) -> BuildResult {
    let mut scene = Scene::new(tag, 1, true);
    if busy {
        // Longer than the quiet that counts, with the agent done.
        slow_commits(&scene, 13);
    }
    let work = scene.pretend(plain_work());
    let on: OnAgent = Arc::new(move |agent: PhaseAgent| {
        agent.screen.feed(b"You've hit your test limit\r\n");
        let end = Instant::now() + Duration::from_secs(if busy { 5 } else { 60 });
        while busy && Instant::now() < end {
            agent.screen.feed(b".");
            std::thread::sleep(Duration::from_millis(100));
        }
        if busy {
            work(agent);
        }
    });
    scene.build_from(on, 1, None, with_limit())
}

fn with_limit() -> Unattended {
    Unattended {
        limit: Some(Limit {
            messages: Some(vec!["You've hit your test limit".into()]),
            reset_pattern: None,
        }),
        ..Unattended::default()
    }
}

/// The project's own hook holds each commit up for `seconds`.
fn slow_commits(scene: &Scene, seconds: u32) {
    let hooks = scene.copy.git(&["rev-parse", "--git-path", "hooks"]);
    let hook = scene.copy.dir.join(hooks).join("pre-commit");
    std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
    std::fs::write(&hook, format!("#!/bin/sh\nsleep {seconds}\n")).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

#[test]
fn an_agent_that_draws_on_at_its_limit_is_at_its_limit() {
    let _one = serial();
    let mut scene = Scene::new("limit drawn", 1, true);
    let on: OnAgent = Arc::new(|agent: PhaseAgent| {
        agent.screen.feed(b"You've hit your test limit\r\n");
        let end = Instant::now() + Duration::from_secs(60);
        while Instant::now() < end {
            agent.screen.feed(b"\x1b[?25l");
            std::thread::sleep(Duration::from_secs(1));
        }
    });
    let result = scene.build_from(on, 1, None, with_limit());
    assert!(matches!(result, BuildResult::AtLimit { .. }), "{result:?}");
}

#[test]
fn a_phase_cut_off_with_its_tasks_ticked_is_built_from_its_start() {
    let _one = serial();
    let mut scene = Scene::new("ticked and cut off", 1, true);
    cut_off_and_built_again(&mut scene, "phase-1.md", false);
}

#[test]
fn a_phase_file_with_a_longer_name_and_a_blocked_row_starts_over_too() {
    let _one = serial();
    let mut scene = Scene::new("long name cut off", 1, true);
    let spec = scene.copy.dir.join(SPEC);
    std::fs::rename(spec.join("phase-1.md"), spec.join("phase-1-setup.md")).unwrap();
    cut_off_and_built_again(&mut scene, "phase-1-setup.md", true);
}

/// The agent ticks its task in `name`, and marks its phase blocked when
/// `block`, before its limit; the next try must build the code again.
fn cut_off_and_built_again(scene: &mut Scene, name: &'static str, block: bool) {
    let base = scene.head();
    // The agent does and ticks its task, then reaches its limit.
    let on: OnAgent = Arc::new(move |agent: PhaseAgent| {
        write(&agent.copy, "src/part-1.js", "export const part = 1;\n");
        let file = format!("{SPEC}/{name}");
        let text = read(&agent.copy, &file).replace("- [ ] **Task", "- [x] **Task");
        write(&agent.copy, &file, &text);
        if block {
            let overview = format!("{SPEC}/overview.md");
            let text = read(&agent.copy, &overview)
                .replace("- [ ] ", "- [!] ")
                .replace("- [/] ", "- [!] ");
            assert!(text.contains("- [!] "), "{text}");
            write(&agent.copy, &overview, &text);
        }
        agent.screen.feed(b"You've hit your test limit\r\n");
    });
    let first = scene.build_from(on, 1, None, with_limit());
    assert!(matches!(first, BuildResult::AtLimit { .. }), "{first:?}");
    // As the scheduler carries on: the code put aside, the spec put back.
    scene.copy.git(&["reset", "--hard", "-q", &base]);
    scene.copy.git(&["clean", "-ffdq"]);
    let dir = scene.record.dir(&scene.home);
    restore_spec_copy(&dir, &scene.copy.dir, Some(FEATURE), false).unwrap();
    let file = format!("{SPEC}/{name}");
    assert!(read(&scene.copy.dir, &file).contains("- [x] **Task"));
    let again = scene.build(Arc::new(move |phase, copy| {
        // As the skill does: nothing in a blocked phase, else the open tasks.
        let blocked = read(copy, &format!("{SPEC}/overview.md")).contains("- [!] ");
        if !blocked && read(copy, &file).contains("- [ ] **Task") {
            write(copy, "src/part-1.js", "export const part = 1;\n");
        }
        report(phase)
    }));
    assert!(matches!(again, BuildResult::Finished { .. }), "{again:?}");
    assert!(scene.copy.dir.join("src/part-1.js").is_file());
    let made = scene.commits_since(&base);
    assert!(scene
        .files_in(&made[0])
        .iter()
        .any(|f| f == "src/part-1.js"));
}

#[test]
fn limit_words_count_in_a_build_only_once_the_agent_is_quiet() {
    let _one = serial();
    let result = shows_limit_words("limit words busy", true);
    assert!(matches!(result, BuildResult::Finished { .. }), "{result:?}");
    let result = shows_limit_words("limit words quiet", false);
    assert!(matches!(result, BuildResult::AtLimit { .. }), "{result:?}");
}

#[test]
fn words_the_build_wrote_never_fail_the_finished_document_step() {
    let _one = serial();
    let mut scene = Scene::new("words of the build", 2, true);
    scene.record.feature = Some(FEATURE.into());
    scene.record.marks_checked = true;
    scene.record.done = vec![Step::Idea, Step::Pathfinder, Step::Plan, Step::Document];
    let file = format!("{SPEC}/phase-1.md");
    let text = read(&scene.copy.dir, &file).replace("- [ ] **Task", "- [!] **Task");
    write(&scene.copy.dir, &file, &text);
    let refused = check_document(&scene.copy.dir, &world().skills, FEATURE).unwrap_err();
    assert!(
        refused[0].contains("specs.mjs check did not pass"),
        "a blocked task with no reason: {refused:?}"
    );
    let base = scene.head();
    let agent = Steps::new(PathBuf::from("node"));
    // Before the build it counts, once the build began it does not.
    let before = drive(&mut scene, Arc::clone(&agent)).drive().unwrap();
    assert!(matches!(before, Reached::Failed(_)), "{before:?}");
    scene.record.build.base = Some(base);
    // Nor does the limit on the plan's phases, which an agent may have passed.
    scene.record.settings.limits.phases = 1;
    let during = drive(&mut scene, agent).drive().unwrap();
    assert!(
        matches!(during, Reached::Documented { phases: 2, .. }),
        "{during:?}"
    );
}

#[test]
fn a_phase_an_agent_adds_during_the_build_is_built_too() {
    let _one = serial();
    let mut scene = Scene::new("added phase", 2, true);
    let base = scene.head();
    let usual = plain_work();
    let result = scene.build(Arc::new(move |phase, copy| {
        if phase == 1 {
            let overview = format!("{SPEC}/overview.md");
            let mut text = read(copy, &overview);
            // Phase 4 is only a line: there is nothing to build it from.
            text.push_str("- [ ] Phase 3: Part 3\n- [ ] Phase 4: Later\n");
            write(copy, &overview, &text);
            let third = read(copy, &format!("{SPEC}/phase-2.md"))
                .replace("Phase 2: Part 2", "Phase 3: Part 3")
                .replace("Task 2.1", "Task 3.1");
            write(copy, &format!("{SPEC}/phase-3.md"), &third);
        }
        usual(phase, copy)
    }));
    let BuildResult::Finished { phases, warnings } = result else {
        panic!("the build did not finish: {result:?}");
    };
    assert_eq!(
        phases.iter().map(|p| p.phase).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    assert!(scene.copy.dir.join("src/part-3.js").is_file());
    assert_eq!(scene.commits_since(&base).len(), 3);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0].phase, 4);
    assert!(warnings[0].text.contains("was not built"));
}

#[test]
fn a_phase_line_with_no_file_costs_no_run_when_a_later_phase_failed() {
    let _one = serial();
    let mut scene = Scene::new("line then failure", 2, true);
    // Phase 1 adds a line with no file; Phase 2 fails its first try.
    let usual = plain_work();
    let failing: PhaseScript = {
        let usual = Arc::clone(&usual);
        Arc::new(move |phase, copy| {
            let overview = format!("{SPEC}/overview.md");
            if phase == 1 {
                let text = read(copy, &overview) + "- [ ] Phase 3: Later\n";
                write(copy, &overview, &text);
                return usual(phase, copy);
            }
            let mut r = report(phase);
            r["result"] = json!("failed");
            r["reason"] = json!("tests");
            r["tests"] = json!({ "ran": true, "passed": false, "summary": "1 fails", "failing": ["notes save"], "expectedFailures": [] });
            r
        })
    };
    let first = scene.build(failing);
    assert!(
        matches!(first, BuildResult::Stopped { phase: 2, .. }),
        "{first:?}"
    );
    assert_eq!(scene.record.build.planned, [1, 2]);

    let on_agent = scene.pretend(Arc::clone(&usual));
    let second = scene.build_from(on_agent, 2, None, Unattended::default());
    let BuildResult::Finished { phases, warnings } = second else {
        panic!("the later try did not finish: {second:?}");
    };
    assert_eq!(phases.iter().map(|p| p.phase).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0].phase, 3);

    // Cut off between the last phase and the build's end: nothing is left.
    let on_agent = scene.pretend(Arc::clone(&usual));
    let third = scene.build_from(on_agent, 3, None, Unattended::default());
    assert!(matches!(third, BuildResult::Finished { .. }), "{third:?}");

    // One of the plan's own phases that lost its file is not left out: its
    // agent starts, and here makes the file again.
    scene.record.build.phases.pop();
    let file = format!("{SPEC}/phase-2.md");
    let text = read(&scene.copy.dir, &file).replace("[x]", "[ ]");
    std::fs::remove_file(scene.copy.dir.join(&file)).unwrap();
    let before = scene.prompts.lock().unwrap().len();
    let on_agent = scene.pretend(Arc::new(move |phase, copy| {
        write(copy, &file, &text);
        usual(phase, copy)
    }));
    let again = scene.build_from(on_agent, 2, None, Unattended::default());
    let BuildResult::Finished { phases, .. } = again else {
        panic!("the lost phase was not built again: {again:?}");
    };
    assert_eq!(phases.iter().map(|p| p.phase).collect::<Vec<_>>(), [1, 2]);
    assert_eq!(scene.prompts.lock().unwrap().len(), before + 1);
}
