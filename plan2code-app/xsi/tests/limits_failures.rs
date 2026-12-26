//! Limits, failures and carrying on (Phase 9): whole runs through XSI's
//! scheduler, from the rebuild to the log entry, with a pretend agent behind
//! every step and a pretend build that commits one phase at a time. Every
//! ending is reached; the program is "killed" in the middle of each step (the
//! run's thread dies there, and a fresh scheduler opens the same folder, as a
//! restart would) and the run carries on; the limits run on a made-up clock.

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chrono::{Duration as Span, Local, Utc};
use git_fixture::{base, folder, git, Repo};
use plan2code_app_lib::agents::{Agent, CustomAgent};
use plan2code_app_lib::loop_driver::Strength;
use plan2code_app_lib::models::StrengthRow;
use plan2code_xsi_lib::agent_runner::{Outcome, RunContext};
use plan2code_xsi_lib::clock::{Clock, FakeClock};
use plan2code_xsi_lib::door::Door;
use plan2code_xsi_lib::guard::CheckJobs;
use plan2code_xsi_lib::line::LineBook;
use plan2code_xsi_lib::outside::GOT_OUT_FIRST;
use plan2code_xsi_lib::project_copy::CopyOf;
use plan2code_xsi_lib::rebuild::{load_runs, Place};
use plan2code_xsi_lib::repair::RepairAgent;
use plan2code_xsi_lib::run::answers::{self, Desk};
use plan2code_xsi_lib::run::ending::{self, EndKind, EndPlace, StopAnswer};
use plan2code_xsi_lib::run::idea::{self, load_leftovers, EndedWhy, NOTE_HEADINGS};
use plan2code_xsi_lib::run::loop_host::{BuildResult, BuildRun};
use plan2code_xsi_lib::run::prompts::{resolve_models, Models};
use plan2code_xsi_lib::run::record::{BuiltPhase, RunRecord};
use plan2code_xsi_lib::run::retry::WorkClock;
use plan2code_xsi_lib::run::steps::{
    save_spec_copy, StepAgent, StepEnd, StepJob, ARCHIVE_DIR, SUMMARY_JSON,
};
use plan2code_xsi_lib::run::{Skills, Step};
use plan2code_xsi_lib::run_log;
use plan2code_xsi_lib::scheduler::{Agents, NotReady, RunTiming, Scheduler, Shared};
use plan2code_xsi_lib::settings::{load_projects, save_project, ProjectSettings};
use serde_json::json;

const FEATURE: &str = "share-notes";
const GOAL: &str = "Make notes easier to share with other hikers";
const PICK: &str = "Share a note by link";

/* ---------------------------------------------------------- the scripts */

/// The installed skills' scripts, made from the repository's own sources.
fn skills() -> Skills {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    let root = ROOT.get_or_init(|| {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src");
        let root = base().join("skills");
        for skill in [
            "plan2code-0-pathfinder",
            "plan2code-1-plan",
            "plan2code-2-document",
            "plan2code-4-finalize",
        ] {
            let scripts = root.join(skill).join("scripts");
            std::fs::create_dir_all(&scripts).unwrap();
            for entry in std::fs::read_dir(src.join("skill-scripts"))
                .unwrap()
                .flatten()
            {
                std::fs::copy(entry.path(), scripts.join(entry.file_name())).unwrap();
            }
            std::fs::copy(
                src.join("plan2code-0-pathfinder-scripts/pathfinder.mjs"),
                scripts.join("pathfinder.mjs"),
            )
            .unwrap();
            for web in [
                root.join(skill).join("web-console"),
                root.join(skill).join("references").join("web-console"),
            ] {
                std::fs::create_dir_all(&web).unwrap();
                std::fs::copy(
                    src.join("web-console/spec-files.mjs"),
                    web.join("spec-files.mjs"),
                )
                .unwrap();
            }
            std::fs::write(root.join(skill).join("SKILL.md"), "# a skill\n").unwrap();
        }
        root
    });
    Skills {
        root: Some(root.clone()),
    }
}

fn node(script: &Path, args: &[&str], cwd: &Path, env: &[(&str, &str)]) -> (i32, String) {
    let mut command = Command::new("node");
    command.arg(script).args(args).current_dir(cwd);
    command.env_remove("XSI_DOOR").env_remove("XSI_KEY");
    for (k, v) in env {
        command.env(k, v);
    }
    let out = command.output().expect("node runs");
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    (out.status.code().unwrap_or(-1), text.trim().to_string())
}

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// Wait for something another thread does. Four minutes without it fail the
/// test by name, where an endless wait would hang every check after it. One
/// minute was too short on a computer busy with something else.
fn wait_until(what: &str, there: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(240);
    while !there() {
        assert!(
            Instant::now() < deadline,
            "four minutes went by without {what}"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Wait until no run is going, with a limit: a whole run takes seconds.
fn idle(s: &Scheduler) {
    let deadline = Instant::now() + Duration::from_secs(300);
    let projects = load_projects(&s.shared.home).0;
    while projects.keys().any(|p| s.is_going(p)) {
        assert!(Instant::now() < deadline, "a run is still going");
        std::thread::sleep(Duration::from_millis(5));
    }
    s.wait_idle();
}

/* ------------------------------------------------ what each step writes */

fn test(pass: bool) -> serde_json::Value {
    json!({ "pass": pass, "why": "checked against the project" })
}

fn idea_entry(text: &str, source: &str, pass: bool) -> serde_json::Value {
    json!({
        "text": text,
        "source": source,
        "goal": GOAL,
        "tests": {
            "servesGoal": test(pass),
            "someoneNotices": test(true),
            "canBeChecked": test(true),
            "notInLog": test(true),
            "nothingOffLimits": test(true),
        },
        "gain": "large for its size",
        "files": ["src/share.js"],
        "lostBecause": if text == PICK { "" } else { "a smaller gain" },
        "cutForLater": "",
    })
}

/// Three ideas and the pick, with its challenge; `None` picks nothing.
fn write_idea(folder: &Path, challenge: Option<u32>) {
    let pick = challenge.is_some();
    let file = json!({
        "ideas": [
            idea_entry(PICK, "person", pick),
            idea_entry("Export notes to CSV", "agent", pick),
            idea_entry("Show a random hiking joke", "agent", false),
        ],
        "pick": pick.then_some(PICK),
        "challenge": challenge,
        "nothingWorthDoing": if pick { json!(null) } else { json!("No idea serves a goal.") },
    });
    write(folder, idea::IDEA_JSON, &file.to_string());
    let note = NOTE_HEADINGS
        .iter()
        .map(|h| format!("{h}\n\nSome words.\n"))
        .collect::<Vec<_>>()
        .join("\n");
    write(folder, idea::IDEA_MD, &note);
}

/// A cleared map and a plan draft, made with Pathfinder's own script.
fn write_pathfinder(folder: &Path) {
    let pf = skills()
        .script("plan2code-0-pathfinder", "pathfinder.mjs")
        .unwrap();
    let spec = format!("specs/{FEATURE}");
    let run = |args: &[&str]| {
        let (code, out) = node(&pf, args, folder, &[]);
        assert_eq!(code, 0, "pathfinder.mjs {args:?}: {out}");
    };
    run(&[
        "init",
        &spec,
        "--destination",
        "Hikers share a note by link.",
        "--scores",
        "20,20,20,20",
        "--fog",
        "How links expire",
    ]);
    run(&[
        "add",
        &spec,
        "--name",
        "Codebase context",
        "--type",
        "legwork-afk",
        "--question",
        "What is here?",
    ]);
    run(&[
        "add",
        &spec,
        "--name",
        "How links expire",
        "--question",
        "When does a link stop working?",
    ]);
    let map = folder.join(&spec).join("pathfinder/map.md");
    let text = std::fs::read_to_string(&map)
        .unwrap()
        .replace("\n- How links expire\n", "\n");
    std::fs::write(&map, text).unwrap();
    for entry in std::fs::read_dir(folder.join(&spec).join("pathfinder/questions"))
        .unwrap()
        .flatten()
    {
        let mut text = std::fs::read_to_string(entry.path()).unwrap();
        text.push_str("\n## Answer\n\nLinks last a week.\n\n**Gist:** Links last a week.\n");
        std::fs::write(entry.path(), text).unwrap();
    }
    run(&["reconcile", &spec]);
    write(
        folder,
        &format!("{spec}/PLAN-DRAFT-20261218.md"),
        "# Plan draft\n\n**Status:** Phase 3 Complete - Resume at Phase 4\n\nWritten by plan2code-0-pathfinder.\n",
    );
    // One choice left unmarked, so the check for missed marks runs.
    write(
        folder,
        &format!("{spec}/ANSWERS.md"),
        "# Answers\n\n## Choices\n\n| Step | Question | Answer | Why | Check this |\n| --- | --- | --- | --- | --- |\n| pathfinder | What is the command called? | share | short | |\n",
    );
}

const COMPLETE_DRAFT: &str = "# Plan draft: share\n\n**Status:** Complete\n\n## 1. Executive Summary\n\nShare notes by link.\n\n## 2. Requirements\n\n### 2.1 Functional\n\n- FR-1: a link opens the note.\n\n### 2.4 Out of scope\n\n- Groups.\n\n## 3. Tech Stack\n\nNode.\n\n## 4. Architecture\n\nOne file.\n\n## 5. Implementation Phases\n\n### Phase 1: Links\n\nCovers FR-1.\n\n## 6. Risks and Mitigations\n\nNone.\n\n## 7. Success Criteria\n\nA link works.\n\n## 9. Assumptions\n\nNone.\n\n<!-- METRICS_JSON {\"phases\": 1} -->\n";

fn write_document(folder: &Path, phases: usize) {
    let mut overview = String::from(
        "# Share - Overview\n\n**Status:** Not Started\n<!-- plan2code-format: 2 -->\n\n## Phase Checklist\n\n",
    );
    for n in 1..=phases {
        overview.push_str(&format!("- [ ] Phase {n}: Part {n}\n"));
        write(
            folder,
            &format!("specs/{FEATURE}/phase-{n}.md"),
            &format!("# Phase {n}: Part {n}\n\n**Status:** Not Started\n\n## Tasks\n\n- [ ] **Task {n}.1:** Do the work.\n\n## Notes\n\nNothing.\n"),
        );
    }
    write(folder, &format!("specs/{FEATURE}/overview.md"), &overview);
}

/// What Finalize leaves: the spec archived with its summary, and the summary
/// file.
fn write_finalize(folder: &Path) {
    let from = folder.join("specs").join(FEATURE);
    let to = folder.join(ARCHIVE_DIR).join(FEATURE);
    let _ = std::fs::remove_dir_all(&to);
    std::fs::create_dir_all(to.parent().unwrap()).unwrap();
    std::fs::rename(&from, &to).unwrap();
    let mut overview = std::fs::read_to_string(to.join("overview.md")).unwrap();
    overview.push_str("\n## Completion Summary\n\nNotes can be shared by link.\n");
    std::fs::write(to.join("overview.md"), overview).unwrap();
    write(
        folder,
        "docs/sharing.md",
        "# Sharing\n\nShare a note by link.\n",
    );
    write(
        folder,
        SUMMARY_JSON,
        &json!({
            "summary": "Notes can now be shared by a link.",
            "changelog": ["Share a note by link."],
            "breaks": false,
        })
        .to_string(),
    );
}

/* -------------------------------------------------------- the pretend */

/// The infographic the pretend agent draws.
const PICTURE: &str = "<!doctype html><html><head><title>Share</title></head><body><h1>Share a note</h1><svg viewBox=\"0 0 9 9\"><circle r=\"4\"/></svg></body></html>";

/// What the pretend agent does for one start in place of its usual work.
type Act = Arc<dyn Fn(&StepJob, &Pretend) -> StepEnd + Send + Sync>;
/// What the pretend build does for a phase in place of its usual work.
type PhaseAct = Arc<dyn Fn(u32, &Path) -> Option<BuildResult> + Send + Sync>;

/// The run's door, as the pretend agent reaches it with `xsi.mjs`.
#[derive(Clone)]
struct DoorSeen {
    tool: PathBuf,
    url: String,
    key: String,
}

#[derive(Default)]
struct Pretend {
    door: Mutex<Option<DoorSeen>>,
    halt: Mutex<Option<Arc<AtomicBool>>>,
    acts: Mutex<BTreeMap<String, Act>>,
    phase_acts: Mutex<BTreeMap<u32, PhaseAct>>,
    /// Every start, by its job name, with its strength, in order.
    jobs: Mutex<Vec<(String, Strength)>>,
    /// The prompts of every start, by its job name.
    prompts: Mutex<BTreeMap<String, String>>,
    /// Points where the program is killed, once each.
    kills: Mutex<BTreeSet<String>>,
    /// The phases the build committed, each time.
    built: Mutex<Vec<u32>>,
    probes: AtomicU32,
    /// The answer the small check of an agent at its limit gives.
    probe_answers: AtomicBool,
    /// How many phases Document writes.
    phases: AtomicU32,
    /// The made-up clock, for steps that take time.
    clock: Mutex<Option<Arc<FakeClock>>>,
    /// Set: the run waits in its setup, before the rebuild, until it is not.
    hold_setup: AtomicBool,
    in_setup: AtomicBool,
    /// Why the agent's short test before a run fails, when it does.
    test_fails: Mutex<Option<NotReady>>,
}

fn done() -> StepEnd {
    StepEnd::of(Outcome::Done)
}

fn said(text: &str) -> StepEnd {
    StepEnd {
        outcome: Outcome::Done,
        said: Some(text.to_string()),
        usage: None,
        last_words: None,
    }
}

/// The program ends here: the run's thread dies, nothing after it is saved.
fn die(point: &str) -> ! {
    std::panic::panic_any(format!("killed at {point}"))
}

impl Pretend {
    fn on(&self, name: &str, act: Act) {
        self.acts.lock().unwrap().insert(name.to_string(), act);
    }

    fn on_phase(&self, phase: u32, act: PhaseAct) {
        self.phase_acts.lock().unwrap().insert(phase, act);
    }

    fn kill_at(&self, point: &str) {
        self.kills.lock().unwrap().insert(point.to_string());
    }

    fn maybe_die(&self, point: &str) {
        if self.kills.lock().unwrap().remove(point) {
            die(point);
        }
    }

    fn names(&self) -> Vec<String> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .map(|j| j.0.clone())
            .collect()
    }

    fn count(&self, prefix: &str) -> usize {
        self.names()
            .iter()
            .filter(|n| n.starts_with(prefix))
            .count()
    }

    /// Ask for a challenge of the pick, have it answered, decide it.
    fn challenge(&self, folder: &Path) -> u32 {
        let door = self.door.lock().unwrap().clone().expect("the door");
        let env = [
            ("XSI_DOOR", door.url.as_str()),
            ("XSI_KEY", door.key.as_str()),
        ];
        let file = format!("{}/choice.json", plan2code_xsi_lib::run::XSI_SPEC_DIR);
        write(
            folder,
            &file,
            &json!({"step":"idea","question":"Which idea does this run build?","options":[PICK,"Export notes to CSV"],"pick":PICK,"reasons":["serves the goal"],"mark":"changes what people see or do"}).to_string(),
        );
        let (code, said) = node(&door.tool, &["ask", &file], folder, &env);
        assert_eq!(code, 0, "{said}");
        let number: u32 = said
            .split_whitespace()
            .nth(1)
            .and_then(|n| n.parse().ok())
            .unwrap_or_else(|| panic!("no number in {said}"));
        if !said.contains("not challenged") {
            let (code, saved) = node(
                &door.tool,
                &[
                    "decide",
                    &number.to_string(),
                    "kept",
                    PICK,
                    "it serves the goal best",
                ],
                folder,
                &env,
            );
            assert_eq!(code, 0, "{saved}");
        }
        number
    }

    /// The usual work of each step.
    fn usual(&self, job: &StepJob) -> StepEnd {
        let f = job.folder.as_path();
        let name = job.name.as_str();
        if name.starts_with("challenge-") {
            return said(
                "STRENGTH: some ARGUMENT: The export reaches more people. BETTER: Export notes to CSV",
            );
        }
        if name.starts_with("marks-check-") {
            return said("NONE");
        }
        match name.split('-').next().unwrap_or("") {
            "idea" => {
                let n = self.challenge(f);
                write(
                    f,
                    "specs/_xsi/ANSWERS.md",
                    &format!("## Choices\n\n| Step | Question | Answer | Why | Check this |\n| --- | --- | --- | --- | --- |\n| idea | Which idea does this run build? | {PICK} | serves the goal | changes what people see or do, challenge {n} |\n"),
                );
                write_idea(f, Some(n));
                done()
            }
            "pathfinder" => {
                write_pathfinder(f);
                done()
            }
            "plan" => {
                write(
                    f,
                    &format!("specs/{FEATURE}/PLAN-DRAFT-20261218.md"),
                    COMPLETE_DRAFT,
                );
                done()
            }
            "document" => {
                write_document(f, self.phases.load(Ordering::SeqCst) as usize);
                done()
            }
            "finalize" => {
                write_finalize(f);
                done()
            }
            "infographic" => {
                write(f, "infographic.html", PICTURE);
                done()
            }
            other => StepEnd::of(Outcome::Crashed(format!(
                "the pretend agent has nothing for {other}"
            ))),
        }
    }

    /// The pretend build: each phase from `from` on writes one file, ticks its
    /// task and is committed, as the loop would.
    fn build_phases(&self, run: &mut BuildRun, from: u32) -> BuildResult {
        let copy = run.copy.to_path_buf();
        if run.record.build.base.is_none() {
            run.record.build.base = Some(git(&copy, &["rev-parse", "HEAD"]));
        }
        run.record.begin(run.home, Step::Build, Utc::now()).unwrap();
        let spec = copy.join("specs").join(FEATURE);
        let phases = std::fs::read_dir(&spec)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("phase-"))
            .count() as u32;
        for n in from..=phases {
            if self
                .halt
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|h| h.load(Ordering::SeqCst))
            {
                let result = BuildResult::Stopped {
                    cause: "halted".into(),
                    phase: n,
                    line: "The run was stopped.".into(),
                    again: false,
                };
                run.record
                    .finish(run.home, Step::Build, "stopped", false, None, Utc::now())
                    .unwrap();
                return result;
            }
            self.maybe_die(&format!("build-{n}-before"));
            let act = self.phase_acts.lock().unwrap().get(&n).cloned();
            if let Some(result) = act.and_then(|act| act(n, &copy)) {
                run.record
                    .finish(run.home, Step::Build, "stopped", false, None, Utc::now())
                    .unwrap();
                return result;
            }
            write(
                &copy,
                &format!("src/part-{n}.js"),
                &format!("export const part = {n};\n"),
            );
            self.maybe_die(&format!("build-{n}-after-file"));
            let file = spec.join(format!("phase-{n}.md"));
            let text = std::fs::read_to_string(&file).unwrap();
            std::fs::write(&file, text.replace("- [ ] **Task", "- [x] **Task")).unwrap();
            git(&copy, &["add", "--", "src", &format!("specs/{FEATURE}")]);
            git(&copy, &["commit", "-q", "-m", &format!("Build part {n}")]);
            self.maybe_die(&format!("build-{n}-after-commit"));
            let commit = git(&copy, &["rev-parse", "HEAD"]);
            run.record.build.phases.push(BuiltPhase {
                phase: n,
                commit: Some(commit.clone()),
            });
            run.record.commits.push(commit.clone());
            run.record.branch_at = Some(commit);
            if run
                .record
                .retry
                .as_ref()
                .is_some_and(|r| r.step == Step::Build)
            {
                run.record.retry = None;
            }
            save_spec_copy(&run.record.dir(run.home), &copy, Some(FEATURE)).unwrap();
            run.record.save(run.home).unwrap();
            self.built.lock().unwrap().push(n);
        }
        run.record.build.last_commit = Some(git(&copy, &["rev-parse", "HEAD"]));
        run.record
            .finish(run.home, Step::Build, "done", true, None, Utc::now())
            .unwrap();
        BuildResult::Finished {
            phases: run.record.build.phases.clone(),
            warnings: Vec::new(),
        }
    }
}

/// The pretend agent for one run's steps.
struct Steps {
    pretend: Arc<Pretend>,
    halt: Arc<AtomicBool>,
    knows_limit: bool,
}

impl StepAgent for Steps {
    fn tool(&self) -> PathBuf {
        self.pretend
            .door
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .tool
            .clone()
    }

    fn run(&self, job: &StepJob) -> StepEnd {
        self.pretend
            .jobs
            .lock()
            .unwrap()
            .push((job.name.clone(), job.strength));
        self.pretend
            .prompts
            .lock()
            .unwrap()
            .insert(job.name.clone(), job.prompt.clone());
        self.pretend.maybe_die(&job.name);
        let act = self.pretend.acts.lock().unwrap().get(&job.name).cloned();
        match act {
            Some(act) => act(job, &self.pretend),
            None => self.pretend.usual(job),
        }
    }

    fn knows_limit(&self) -> bool {
        self.knows_limit
    }

    fn halted(&self) -> bool {
        self.halt.load(Ordering::SeqCst)
    }
}

/// The pretend agents of every run of the test.
struct PretendAgents {
    pretend: Arc<Pretend>,
    /// Whether the agent's entry names its limit messages.
    knows_limit: bool,
}

fn pretend_entry(id: &str) -> Agent {
    Agent::Custom(CustomAgent {
        id: id.into(),
        name: "Pretend agent".into(),
        command: "pretend".into(),
        args: vec!["{prompt}".into()],
        prompt: String::new(),
        bypass_args: vec![],
        model_args: vec![],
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

impl Agents for PretendAgents {
    fn agent(&self, id: &str) -> Option<Agent> {
        id.starts_with("pretend").then(|| pretend_entry(id))
    }

    fn models(
        &self,
        agent: &Agent,
        strengths: &plan2code_xsi_lib::settings::Strengths,
    ) -> Result<Models, String> {
        resolve_models(agent, &rows(), strengths)
    }

    fn steps(
        &self,
        _agent: &Agent,
        ctx: &RunContext,
        _run_dir: &Path,
        halt: Arc<AtomicBool>,
    ) -> Arc<dyn StepAgent> {
        *self.pretend.door.lock().unwrap() = Some(DoorSeen {
            tool: ctx.tool.clone(),
            url: ctx.door.url(),
            key: ctx.keys.agent.clone(),
        });
        *self.pretend.halt.lock().unwrap() = Some(Arc::clone(&halt));
        Arc::new(Steps {
            pretend: Arc::clone(&self.pretend),
            halt,
            knows_limit: self.knows_limit,
        })
    }

    fn build(&self, run: &mut BuildRun, from_phase: u32) -> BuildResult {
        self.pretend.build_phases(run, from_phase)
    }

    fn repair(
        &self,
        _agent: &Agent,
        _strength: Strength,
        _ctx: &RunContext,
        _run_dir: &Path,
        _halt: Arc<AtomicBool>,
    ) -> Option<Box<dyn RepairAgent>> {
        None
    }

    fn test(&self, _: &Agent, folder: &Path, _: Arc<AtomicBool>) -> Result<(), NotReady> {
        assert!(folder.join(".git").exists(), "the copy is there");
        match self.pretend.test_fails.lock().unwrap().clone() {
            Some(why) => Err(why),
            None => Ok(()),
        }
    }

    fn probe(&self, _agent: &str) -> bool {
        self.pretend.probes.fetch_add(1, Ordering::SeqCst);
        self.pretend.probe_answers.load(Ordering::SeqCst)
    }

    fn checkpoint(&self, point: &str) {
        self.pretend.maybe_die(point);
        if point == "rebuild" && self.pretend.hold_setup.load(Ordering::SeqCst) {
            self.pretend.in_setup.store(true, Ordering::SeqCst);
            wait_until("the setup to go on", || {
                !self.pretend.hold_setup.load(Ordering::SeqCst)
            });
        }
    }
}

/* -------------------------------------------------------- the scenario */

struct World {
    home: PathBuf,
    person: Repo,
    clock: Arc<FakeClock>,
    pretend: Arc<Pretend>,
    door: Arc<Door>,
    knows_limit: bool,
    /// An answer to Stop is kept after a moment, not after 20 seconds.
    quick_stop: bool,
}

impl World {
    fn new(tag: &str) -> World {
        let home = folder(&format!("{tag} home"));
        let person = Repo::new(tag);
        person.write("src/notes.js", "export const notes = [];\n");
        person.write(".gitignore", "node_modules/\n");
        person.commit("The project");
        let pretend = Arc::new(Pretend::default());
        pretend.phases.store(2, Ordering::SeqCst);
        let clock = Arc::new(FakeClock::at(Local::now()));
        *pretend.clock.lock().unwrap() = Some(Arc::clone(&clock));
        let world = World {
            home,
            person,
            clock,
            pretend,
            door: Door::start().unwrap(),
            knows_limit: true,
            quick_stop: false,
        };
        world.save("p", world.settings("pretend"));
        world
    }

    fn settings(&self, agent: &str) -> ProjectSettings {
        ProjectSettings {
            folder: self.person.dir.clone(),
            agent: agent.into(),
            goals: vec![GOAL.into()],
            ideas: vec![PICK.into()],
            on: true,
            ..ProjectSettings::default()
        }
    }

    fn save(&self, name: &str, settings: ProjectSettings) {
        save_project(&self.home, name, &settings).unwrap();
    }

    /// XSI started: the line read from its file, a fresh scheduler.
    fn start(&self) -> Arc<Scheduler> {
        let clock: Arc<dyn Clock> = self.clock.clone();
        let line = LineBook::open(&self.home, Arc::clone(&clock)).unwrap();
        let desk = Arc::new(Desk::default());
        answers::connect(&self.door, Arc::clone(&desk));
        Scheduler::new(Shared {
            home: self.home.clone(),
            clock,
            line: Arc::new(line),
            door: Arc::clone(&self.door),
            jobs: Arc::new(CheckJobs::default()),
            desk,
            agents: Arc::new(PretendAgents {
                pretend: Arc::clone(&self.pretend),
                knows_limit: self.knows_limit,
            }),
            skills: skills(),
            timing: RunTiming {
                step_limit: Duration::from_secs(60),
                challenge_limit: Duration::from_secs(30),
                repair_limit: Duration::from_secs(30),
                tick: Duration::from_millis(1),
                stop_limit: Duration::from_millis(if self.quick_stop { 100 } else { 20_000 }),
            },
            build: Default::default(),
        })
    }

    /// Run now on `project`, then look until no run is going.
    fn run_now(&self, s: &Arc<Scheduler>, project: &str) {
        s.run_now(project, true).unwrap();
        self.settle(s);
    }

    /// Look, and wait for the runs that start, until nothing more starts.
    fn settle(&self, s: &Arc<Scheduler>) {
        for _ in 0..4 {
            s.tick().unwrap();
            idle(s);
        }
    }

    fn record(&self, project: &str, number: u32) -> RunRecord {
        RunRecord::load(&self.home, project, number)
            .unwrap()
            .unwrap()
    }

    fn ending(&self, number: u32) -> (EndKind, String) {
        let ending = self.record("p", number).ending.expect("the run ended");
        (ending.kind, ending.reason)
    }

    /// The commits on `XSI` after main, oldest first, by subject.
    fn on_branch(&self) -> Vec<String> {
        let text = self
            .person
            .git(&["log", "--reverse", "--format=%s", "main..XSI"]);
        text.lines().map(str::to_string).collect()
    }

    /// The person's own list as it is saved now.
    fn ideas(&self) -> Vec<String> {
        load_projects(&self.home).0["p"].ideas.clone()
    }

    fn refs(&self, prefix: &str) -> Vec<String> {
        self.person
            .git(&["for-each-ref", "--format=%(refname)", prefix])
            .lines()
            .map(str::to_string)
            .collect()
    }
}

fn finished_branch() -> Vec<String> {
    vec![
        "Build part 1".to_string(),
        "Build part 2".to_string(),
        PICK.to_string(),
    ]
}

/* ----------------------------------------------------------- endings */

#[test]
fn a_whole_run_finishes_from_the_idea_to_its_log_entry() {
    let w = World::new("finished");
    let mut settings = w.settings("pretend");
    settings.ideas.push("Another idea".into());
    w.save("p", settings);
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.on_branch(), finished_branch());
    let record = w.record("p", 1);
    assert!(record.build.final_commit.is_some());
    // Built, the idea is used up: the next run does not get it again.
    assert_eq!(w.ideas(), ["Another idea"]);
    assert_eq!(
        load_runs(&w.home, "p").unwrap()[&1].stack.place,
        Place::OnStack
    );
    let log = run_log::load(&w.home, "p").unwrap();
    assert_eq!(log.entries[0].ending, Some(EndKind::Finished));
    assert_eq!(log.entries[0].why.as_deref(), Some("Every step finished."));
    // Each step once, and the place is free again.
    assert_eq!(
        w.pretend.names(),
        [
            "idea",
            "challenge-1-1",
            "pathfinder",
            "plan",
            "marks-check-1",
            "document",
            "finalize",
            "infographic"
        ]
    );
    let line = s.shared.line.state();
    assert!(
        line.running.is_empty() && line.carrying.is_empty(),
        "{line:?}"
    );
    assert!(record.worked_secs >= 0.0);
}

/// Where the run's infographic is kept.
fn picture(w: &World) -> PathBuf {
    w.record("p", 1).dir(&w.home).join("infographic.html")
}

/// What the run's record says of its infographic: drawn, or why not.
fn why_no_picture(w: &World) -> String {
    let drawing = w.record("p", 1).infographic.expect("it was tried");
    assert!(!drawing.drawn && !picture(w).exists());
    drawing.why
}

#[test]
fn a_finished_run_keeps_its_infographic_drawn_after_the_last_commit() {
    let w = World::new("infographic");
    let person = w.person.dir.clone();
    w.pretend.on(
        "infographic",
        Arc::new(move |job: &StepJob, pretend: &Pretend| {
            // The last commit is made, and the agent is not in the project.
            assert_eq!(git(&person, &["log", "-1", "--format=%s", "XSI"]), PICK);
            assert!(!job.folder.join("src").exists() && !job.folder.join("specs").exists());
            pretend.usual(job)
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(std::fs::read_to_string(picture(&w)).unwrap(), PICTURE);
    assert!(w.record("p", 1).infographic.unwrap().drawn);
    assert_eq!(w.on_branch(), finished_branch());
    let prompts = w.pretend.prompts.lock().unwrap();
    let prompt = &prompts["infographic"];
    assert!(prompt.contains(PICK) && prompt.contains("Notes can now be shared by a link."));
    // One try of Finalize still reads as one.
    assert_eq!(w.record("p", 1).tries_of(Step::Finalize), 1);
}

#[test]
fn an_infographic_that_fails_never_costs_the_run() {
    let limit: Act = Arc::new(|_, _| {
        StepEnd::of(Outcome::AtLimit {
            message: "limit reached".into(),
            until: None,
        })
    });
    let crash: Act = Arc::new(|_, _| StepEnd::of(Outcome::Crashed("it fell over".into())));
    // Ended by XSI at the drawing's own time limit, with nobody at Stop.
    let slow: Act = Arc::new(|_, _| StepEnd::of(Outcome::Stopped));
    for (act, words) in [
        (limit, "usage limit"),
        (crash, "it fell over"),
        (slow, "too long"),
    ] {
        let w = World::new("infographic fails");
        w.pretend.on("infographic", act);
        let s = w.start();
        w.run_now(&s, "p");
        assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
        assert_eq!(w.on_branch(), finished_branch());
        let why = why_no_picture(&w);
        assert!(why.contains(words), "{why}");
        assert_eq!(w.pretend.count("infographic"), 1);
    }
}

#[test]
fn an_infographic_with_a_script_is_asked_for_once_more() {
    let bad: Act = Arc::new(|job: &StepJob, _: &Pretend| {
        let page = PICTURE.replace("</body>", "<script>1</script></body>");
        write(&job.folder, "infographic.html", &page);
        done()
    });
    // Put right the second time.
    let w = World::new("infographic fixed");
    w.pretend.on("infographic", Arc::clone(&bad));
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(std::fs::read_to_string(picture(&w)).unwrap(), PICTURE);
    assert!(w.pretend.prompts.lock().unwrap()["infographic-2"].contains("script"));

    // Never put right: none is kept, and the run is finished.
    let w = World::new("infographic refused");
    w.pretend.on("infographic", Arc::clone(&bad));
    w.pretend.on("infographic-2", bad);
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished);
    assert!(why_no_picture(&w).contains("script"));
    assert_eq!(w.pretend.count("infographic"), 2);
}

#[test]
fn stopped_while_drawing_the_run_carries_on_at_the_infographic() {
    let w = World::new("stop infographic");
    w.pretend.on("infographic", until_stopped());
    let s = w.start();
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    wait_until("the drawing", || w.pretend.count("infographic") == 1);
    assert!(s.stop("p").unwrap());
    idle(&s);
    s.answer_stop("p", Some(StopAnswer::CarryOnLater)).unwrap();
    let record = w.record("p", 1);
    assert!(record.ending.is_none() && record.infographic.is_none());

    w.pretend.acts.lock().unwrap().remove("infographic");
    s.carry_on_now("p").unwrap();
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert!(picture(&w).is_file());
    assert_eq!(w.pretend.count("finalize"), 1);
    assert_eq!(w.on_branch(), finished_branch());
}

#[test]
fn killed_while_drawing_the_run_carries_on_at_the_infographic() {
    let w = killed_at("infographic");
    assert_eq!(w.pretend.count("finalize"), 1);
    assert_eq!(w.pretend.count("infographic"), 2);
    assert!(picture(&w).is_file());
    assert_eq!(w.on_branch(), finished_branch());
}

#[test]
fn nothing_worth_doing_and_too_big_end_with_their_reasons() {
    let w = World::new("nothing");
    w.pretend.on(
        "idea",
        Arc::new(|job: &StepJob, _: &Pretend| {
            write_idea(&job.folder, None);
            done()
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::NothingWorthDoing);
    assert_eq!(why, "No idea serves a goal.");
    assert!(w.on_branch().is_empty());

    // Too big: three phases where one is allowed, and no first piece.
    let w = World::new("too big");
    let mut settings = w.settings("pretend");
    settings.limits.phases = 1;
    w.save("p", settings);
    w.pretend.phases.store(3, Ordering::SeqCst);
    w.pretend.on(
        "cut",
        Arc::new(|job: &StepJob, _: &Pretend| {
            write(
                &job.folder,
                "specs/_xsi/cut.json",
                r#"{"piece": false, "reason": "it is all one piece"}"#,
            );
            done()
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::TooBig);
    assert!(why.contains("cannot be cut"), "{why}");
    assert!(w.ideas().is_empty(), "too big as it is, so off the list");
    // As an idea that did not pass the tests.
    let leftovers = load_leftovers(&w.home, "p").unwrap();
    assert!(leftovers
        .ended
        .iter()
        .any(|e| e.idea == PICK && e.why == EndedWhy::DidNotPass && e.run == 1));
}

#[test]
fn a_setup_that_fails_could_not_start() {
    let w = World::new("no start");
    let mut settings = w.settings("pretend");
    settings.setup_command = "node -e \"process.exit(3)\"".into();
    w.save("p", settings);
    let s = w.start();
    w.run_now(&s, "p");
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::CouldNotStart);
    assert!(why.contains("setup command"), "{why}");
    assert!(w.pretend.names().is_empty());
    let log = run_log::load(&w.home, "p").unwrap();
    assert_eq!(log.entries[0].ending, Some(EndKind::CouldNotStart));
}

#[test]
fn a_phase_that_fails_three_times_breaks_the_run_and_its_work_leaves_the_branch() {
    let w = World::new("broke");
    w.pretend.on_phase(
        2,
        Arc::new(|_, copy: &Path| {
            write(copy, "src/half.js", "half\n");
            Some(BuildResult::Stopped {
                cause: "crash".into(),
                phase: 2,
                line: "The agent crashed in Phase 2.".into(),
                again: true,
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(why.contains("build step failed 3 times"), "{why}");
    // Phase 1 finished, yet it left the branch, and is kept.
    assert!(w.on_branch().is_empty(), "{:?}", w.on_branch());
    let kept = w.refs("refs/xsi/p/runs/1/");
    assert_eq!(kept, ["refs/xsi/p/runs/1/failed"], "{kept:?}");
    let kept_log = w
        .person
        .git(&["log", "--format=%s", "refs/xsi/p/runs/1/failed"]);
    assert!(kept_log.contains("Build part 1"), "{kept_log}");
    // The half-done files of each try were put aside, not lost.
    assert!(!w.refs("refs/xsi/p/unfinished/").is_empty());
    // One more try for the idea; the place is free.
    let leftovers = load_leftovers(&w.home, "p").unwrap();
    assert!(leftovers
        .ended
        .iter()
        .any(|e| e.idea == PICK && e.why == EndedWhy::Broke));
    assert_eq!(
        load_runs(&w.home, "p").unwrap()[&1].stack.place,
        Place::Failed
    );
    assert!(s.shared.line.state().running.is_empty());
    assert_eq!(w.record("p", 1).failures["build-phase-2"], 3);
    // Still on the person's list for its one more try, and off it after that.
    assert_eq!(w.ideas(), [PICK]);
    w.run_now(&s, "p");
    assert_eq!(w.ending(2).0, EndKind::BrokePartway);
    assert!(w.ideas().is_empty(), "{:?}", w.ideas());
}

#[test]
fn an_agent_that_changed_and_fails_its_test_starts_no_run() {
    let w = World::new("agent changed");
    *w.pretend.test_fails.lock().unwrap() = Some(NotReady::Failed("it asked a question".into()));
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(
        w.ending(1),
        (EndKind::CouldNotStart, "it asked a question".to_string())
    );
    assert!(w.pretend.names().is_empty(), "no step started");
    *w.pretend.test_fails.lock().unwrap() = None;
    w.run_now(&s, "p");
    assert_eq!(w.ending(2).0, EndKind::Finished);
}

/// A branch of the person's with a commit of its own.
fn login_branch(w: &World) -> String {
    w.person.git(&["checkout", "-q", "-b", "feature/login"]);
    w.person.write("login.js", "1\n");
    let mine = w.person.commit("Login");
    w.person.git(&["checkout", "-q", "main"]);
    mine
}

#[test]
fn an_agent_that_switches_to_the_persons_branch_never_moves_it() {
    // In a planning step: the try fails, the next one works.
    let w = World::new("switched");
    let mine = login_branch(&w);
    w.pretend.on(
        "plan",
        Arc::new(|job: &StepJob, p: &Pretend| {
            git(
                &job.folder,
                &["commit", "-q", "--allow-empty", "-m", "The agent's own"],
            );
            git(&job.folder, &["checkout", "-q", "feature/login"]);
            p.usual(job)
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.person.git(&["rev-parse", "feature/login"]), mine);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.pretend.count("plan"), 2);
    assert_eq!(w.on_branch(), finished_branch(), "its commit left XSI");

    // In the build, until the run fails: its work leaves XSI, not feature/login.
    let w = World::new("switched build");
    let mine = login_branch(&w);
    w.pretend.on_phase(
        2,
        Arc::new(|_, copy: &Path| {
            git(copy, &["checkout", "-q", "feature/login"]);
            Some(BuildResult::Stopped {
                cause: "not-on-branch".into(),
                phase: 2,
                line: "The copy was switched.".into(),
                again: true,
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::BrokePartway);
    assert_eq!(w.person.git(&["rev-parse", "feature/login"]), mine);
    assert!(w.on_branch().is_empty(), "{:?}", w.on_branch());
}

#[test]
fn a_new_branch_where_xsi_stands_costs_no_try() {
    let w = World::new("new branch");
    w.pretend.on(
        "plan",
        Arc::new(|job: &StepJob, p: &Pretend| {
            git(&job.folder, &["checkout", "-q", "-b", "feature/mine"]);
            p.usual(job)
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.pretend.count("plan"), 1);
    assert_eq!(w.on_branch(), finished_branch());
}

#[test]
fn a_finished_run_whose_end_could_not_be_written_ends_finished_later() {
    let w = World::new("late end");
    let s = w.start();
    w.run_now(&s, "p");
    // As it is saved when the very last write failed: on the stack, not ended.
    let mut record = w.record("p", 1);
    record.ending = None;
    record.ended = None;
    record.save(&w.home).unwrap();
    let app = plan2code_xsi_lib::settings::load_app(&w.home).unwrap();
    let copy = CopyOf::new(&w.home, &app, "p", &record.settings);
    let place = EndPlace {
        home: &w.home,
        copy: Some(&copy),
        line: None,
    };
    let why = "run.json could not be written";
    // Another run's file cannot be read: its end waits, and its work stays.
    let other = w.home.join("projects/p/runs/2");
    std::fs::create_dir_all(other.join("run.json")).unwrap();
    let mut end = || {
        ending::end(
            &place,
            &mut record,
            EndKind::BrokePartway,
            why,
            None,
            Utc::now(),
        )
    };
    end().unwrap_err();
    assert_eq!(w.on_branch(), finished_branch(), "nothing left the branch");
    std::fs::remove_dir_all(&other).unwrap();
    end().unwrap();
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.on_branch(), finished_branch(), "it stays to be judged");
    assert_eq!(
        load_runs(&w.home, "p").unwrap()[&1].stack.place,
        Place::OnStack
    );
}

#[test]
fn a_list_that_cannot_be_saved_does_not_undo_a_finished_run() {
    let w = World::new("list locked");
    let file = plan2code_xsi_lib::settings::project_file(&w.home, "p");
    let blocked = file.clone();
    w.pretend.on(
        "finalize",
        Arc::new(move |job: &StepJob, p: &Pretend| {
            std::fs::write(&blocked, "not json").unwrap();
            p.usual(job)
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    let notes = w.record("p", 1).notes;
    assert!(
        notes.iter().any(|n| n.contains("take it off yourself")),
        "{notes:?}"
    );
}

#[test]
fn a_limit_or_a_stop_during_the_marks_check_leaves_it_for_later() {
    let w = World::new("marks limit");
    let until = w.clock.now() + Span::hours(1);
    w.pretend.on(
        "marks-check-1",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "You've hit your limit".into(),
                until: Some(until),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert!(!w.record("p", 1).marks_checked);
    assert_eq!(s.shared.line.state().limits.len(), 1);
    // Stopped in the check, on its second go.
    w.pretend.on("marks-check-1", until_stopped());
    w.clock.advance(Span::minutes(63));
    s.tick().unwrap();
    wait_until("the check", || w.pretend.count("marks-check-1") == 2);
    assert!(s.stop("p").unwrap());
    idle(&s);
    assert!(!w.record("p", 1).marks_checked);
    w.pretend.acts.lock().unwrap().clear();
    s.answer_stop("p", Some(StopAnswer::CarryOnLater)).unwrap();
    s.carry_on_now("p").unwrap();
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.pretend.count("marks-check"), 3);
    let record = w.record("p", 1);
    assert!(record.marks_checked && !record.marks_check_failed);
}

#[test]
fn a_run_that_waited_carries_on_without_looking_at_main_again() {
    let w = World::new("main looked at once");
    let offline = w.home.join("offline");
    let mut settings = w.settings("pretend");
    settings.setup_command = format!(
        "node -e \"process.exit(require('fs').existsSync('{}') ? 3 : 0)\"",
        offline.to_string_lossy().replace('\\', "/")
    );
    settings.check_command = "node -e \"process.exit(0)\"".into();
    w.save("p", settings);
    let until = w.clock.now() + Span::hours(1);
    w.pretend.on(
        "plan",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "You've hit your limit".into(),
                until: Some(until),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(s.shared.line.state().limits.len(), 1);
    w.pretend.acts.lock().unwrap().clear();
    // Main's saved round no longer counts, and its setup would fail now.
    std::fs::remove_file(w.home.join("projects/p/checks.json")).unwrap();
    std::fs::write(&offline, "").unwrap();
    w.clock.advance(Span::minutes(63));
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
}

#[test]
fn a_limit_in_the_short_test_makes_the_run_wait_and_its_setup_goes_again() {
    let w = World::new("test limit");
    let until = w.clock.now() + Span::hours(1);
    *w.pretend.test_fails.lock().unwrap() = Some(NotReady::AtLimit {
        said: "You've hit your limit".into(),
        until: Some(until.with_timezone(&Utc)),
    });
    let s = w.start();
    w.run_now(&s, "p");
    let record = w.record("p", 1);
    assert!(record.ending.is_none(), "{:?}", record.ending);
    assert!(record.notes.iter().any(|n| n.contains("usage limit")));
    let line = s.shared.line.state();
    assert_eq!(line.limits[0].until, Some(until.with_timezone(&Utc)));
    assert_eq!(line.carrying.len(), 1);
    assert!(line.running.is_empty(), "its place is free");
    assert!(w.pretend.names().is_empty(), "no step started");
    *w.pretend.test_fails.lock().unwrap() = None;
    w.clock.advance(Span::minutes(63));
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
}

#[test]
fn a_limit_or_a_stop_during_a_missed_marks_challenge_leaves_it_for_later() {
    let w = World::new("challenge limit");
    // The check finds the one row Pathfinder left unmarked.
    w.pretend.on(
        "marks-check-1",
        Arc::new(|_: &StepJob, _: &Pretend| said("MARK 1: hard to undo")),
    );
    w.pretend
        .on("marks", Arc::new(|_: &StepJob, _: &Pretend| done()));
    let until = w.clock.now() + Span::hours(1);
    w.pretend.on(
        "challenge-2-1",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "You've hit your limit".into(),
                until: Some(until),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let record = w.record("p", 1);
    assert!(!record.marks_checked && record.marks_found.is_some());
    assert_eq!(s.shared.line.state().limits.len(), 1);
    let challenge = || {
        let run = w.home.join("projects/p/runs/1");
        answers::Challenges::of_run(&run).get(2).unwrap()
    };
    assert!(!challenge().settled(), "a limit settles nothing");
    // Stopped in the same challenge, on its second go.
    w.pretend.on("challenge-2-1", until_stopped());
    w.clock.advance(Span::minutes(63));
    s.tick().unwrap();
    wait_until("the challenge", || w.pretend.count("challenge-2-1") == 2);
    assert!(s.stop("p").unwrap());
    idle(&s);
    assert!(!challenge().settled(), "nor does a stop");
    w.pretend.acts.lock().unwrap().remove("challenge-2-1");
    s.answer_stop("p", Some(StopAnswer::CarryOnLater)).unwrap();
    s.carry_on_now("p").unwrap();
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert!(challenge().answer.is_some());
    assert_eq!(w.pretend.count("marks-check"), 1, "the check ran once");
    let record = w.record("p", 1);
    assert!(record.marks_checked && record.marks_found.is_none());
    assert_eq!(record.added_marks.len(), 1);
}

#[test]
fn a_failed_runs_spec_is_still_saved_after_its_work_left_the_branch() {
    let w = World::new("spec kept");
    let critical: PhaseAct = Arc::new(|n, copy: &Path| {
        // The spec's last state, which no commit holds.
        write(copy, &format!("specs/{FEATURE}/late.md"), "late\n");
        Some(BuildResult::Stopped {
            cause: "critical".into(),
            phase: n,
            line: "A Critical finding is left.".into(),
            again: false,
        })
    });
    w.pretend.on_phase(2, critical);
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::BrokePartway);
    assert!(w.on_branch().is_empty());
    let saved = w.home.join("projects/p/runs/1/specs").join(FEATURE);
    assert!(saved.join("overview.md").is_file());
    assert!(saved.join("late.md").is_file());

    // Left on another branch, whose files are not the run's.
    let w = World::new("spec elsewhere");
    let _ = login_branch(&w);
    w.pretend.on_phase(
        2,
        Arc::new(|n, copy: &Path| {
            git(copy, &["checkout", "-q", "-f", "feature/login"]);
            write(
                copy,
                &format!("specs/{FEATURE}/overview.md"),
                "not the run's\n",
            );
            Some(BuildResult::Stopped {
                cause: "critical".into(),
                phase: n,
                line: "A Critical finding is left.".into(),
                again: false,
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::BrokePartway);
    let saved = w.home.join("projects/p/runs/1/specs").join(FEATURE);
    let overview = std::fs::read_to_string(saved.join("overview.md")).unwrap();
    assert!(overview.contains("Phase Checklist"), "{overview}");
}

#[test]
fn a_built_run_whose_end_fails_is_finished_later_and_never_taken_off() {
    let w = World::new("built end fails");
    // Another run's file cannot be read, so this one cannot join the stack.
    let other = w.home.join("projects/p/runs/7");
    let blocked = other.join("run.json");
    w.pretend.on(
        "finalize",
        Arc::new(move |job: &StepJob, p: &Pretend| {
            std::fs::create_dir_all(&blocked).unwrap();
            p.usual(job)
        }),
    );
    let s = w.start();
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    idle(&s);
    let _ = s.tick();
    assert!(w.record("p", 1).ending.is_none());
    assert_eq!(w.on_branch(), finished_branch(), "nothing left the branch");
    assert!(
        s.shared.line.state().running.is_empty(),
        "the other projects go on"
    );
    std::fs::remove_dir_all(&other).unwrap();
    s.tick().unwrap();
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.on_branch(), finished_branch());
    assert_eq!(
        load_runs(&w.home, "p").unwrap()[&1].stack.place,
        Place::OnStack
    );
}

#[test]
fn a_built_run_with_no_end_is_ended_before_the_next_rebuild() {
    let w = World::new("built no end");
    let s = w.start();
    w.run_now(&s, "p");
    // As XSI finds it after it quit before the end could be written.
    let mut record = w.record("p", 1);
    record.ending = None;
    record.ended = None;
    record.save(&w.home).unwrap();
    let mut file = load_runs(&w.home, "p").unwrap().remove(&1).unwrap();
    file.stack = Default::default();
    plan2code_xsi_lib::rebuild::save_run(&w.home, "p", 1, &file).unwrap();
    let app = plan2code_xsi_lib::settings::load_app(&w.home).unwrap();
    let copy = CopyOf::new(&w.home, &app, "p", &record.settings);
    ending::take_left_work_off(&w.home, &copy, &[]).unwrap();
    assert_eq!(w.ending(1).0, EndKind::Finished);
    assert_eq!(
        load_runs(&w.home, "p").unwrap()[&1].stack.place,
        Place::OnStack
    );
}

/// Run `number` as it is on disk when its end could not be written: `built`
/// says whether its last commit was made, `listed` whether it joined the list.
fn without_its_end(w: &World, number: u32, built: bool, listed: bool) -> CopyOf {
    let mut record = w.record("p", number);
    record.ending = None;
    record.ended = None;
    if !built {
        record.build.final_commit = None;
    }
    record.save(&w.home).unwrap();
    if !listed {
        let mut file = load_runs(&w.home, "p").unwrap().remove(&number).unwrap();
        file.stack = Default::default();
        plan2code_xsi_lib::rebuild::save_run(&w.home, "p", number, &file).unwrap();
    }
    let app = plan2code_xsi_lib::settings::load_app(&w.home).unwrap();
    CopyOf::new(&w.home, &app, "p", &record.settings)
}

#[test]
fn a_run_ended_late_never_moves_the_branch_of_a_later_run() {
    for settled_first in [true, false] {
        let w = World::new(&format!("late end {settled_first}"));
        let s = w.start();
        w.run_now(&s, "p");
        if settled_first {
            without_its_end(&w, 1, false, false);
        }
        // The same idea again: run 1 used it up.
        w.save("p", w.settings("pretend"));
        w.run_now(&s, "p");
        assert_eq!(w.ending(2).0, EndKind::Finished, "{:?}", w.ending(2));
        let branch = w.on_branch();
        if !settled_first {
            // Its end is tried again only now, with run 2 on the branch.
            let copy = without_its_end(&w, 1, false, false);
            ending::take_left_work_off(&w.home, &copy, &[]).unwrap();
        }
        assert_eq!(w.on_branch(), branch, "run 2's work stays");
        assert!(!branch.is_empty());
        let record = w.record("p", 1);
        assert_eq!(record.ending.unwrap().kind, EndKind::BrokePartway);
        assert!(!record.kept.is_empty(), "its commits are kept");
        let runs = load_runs(&w.home, "p").unwrap();
        assert_eq!(runs[&1].stack.place, Place::Failed);
        assert_eq!(runs[&2].stack.place, Place::OnStack);
    }
}

#[test]
fn a_run_found_on_a_server_is_not_finished_when_its_end_is_written_late() {
    for place in [Place::Building, Place::Failed] {
        let w = World::new(&format!("late got out {place:?}"));
        let server = git_fixture::server(&format!("late got out {place:?}"));
        w.person
            .git(&["remote", "add", "origin", &server.to_string_lossy()]);
        let s = w.start();
        w.run_now(&s, "p");
        assert_eq!(w.ending(1).0, EndKind::Finished);
        let copy = without_its_end(&w, 1, true, false);
        let mut file = load_runs(&w.home, "p").unwrap().remove(&1).unwrap();
        file.stack.place = place;
        plan2code_xsi_lib::rebuild::save_run(&w.home, "p", 1, &file).unwrap();
        git(
            &copy.path(),
            &["push", "-q", "origin", "HEAD:refs/heads/oops"],
        );
        ending::take_left_work_off(&w.home, &copy, &[]).unwrap();
        let (kind, why) = w.ending(1);
        assert_eq!(kind, EndKind::BrokePartway, "{why}");
        assert!(why.starts_with(GOT_OUT_FIRST), "{why}");
        assert!(w.on_branch().is_empty());
    }
}

#[test]
fn a_late_end_says_when_the_servers_could_not_be_asked() {
    let w = World::new("late unknown");
    let s = w.start();
    w.run_now(&s, "p");
    let copy = without_its_end(&w, 1, true, false);
    let away = folder("late unknown server").join("away");
    w.person
        .git(&["remote", "add", "origin", &away.to_string_lossy()]);
    ending::take_left_work_off(&w.home, &copy, &[]).unwrap();
    assert_eq!(w.ending(1).0, EndKind::Finished);
    let notes = w.record("p", 1).notes;
    assert!(
        notes.iter().any(|n| n.contains("XSI cannot tell")),
        "{notes:?}"
    );
}

#[test]
fn a_wrong_idea_stays_wrong_when_the_run_also_got_out() {
    let w = World::new("wrong and out");
    let s = w.start();
    w.run_now(&s, "p");
    let copy = without_its_end(&w, 1, false, false);
    let mut record = w.record("p", 1);
    let warning = format!("{GOT_OUT_FIRST} oops on origin.");
    record.got_out = Some(warning.clone());
    let place = ending::EndPlace {
        home: &w.home,
        copy: Some(&copy),
        line: None,
    };
    ending::end(
        &place,
        &mut record,
        EndKind::StoppedByYou,
        "You stopped it: a wrong idea.",
        Some(StopAnswer::WrongIdea),
        Utc::now(),
    )
    .unwrap();
    assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
    let record = w.record("p", 1);
    assert_eq!(record.stop_answer, Some(StopAnswer::WrongIdea));
    assert!(record.notes.contains(&warning), "the warning is kept");
    let left = plan2code_xsi_lib::run::idea::load_leftovers(&w.home, "p").unwrap();
    let why = left.ended.last().unwrap().why;
    assert_eq!(
        why,
        plan2code_xsi_lib::run::idea::EndedWhy::RejectedWrongIdea
    );
}

#[test]
fn a_rejection_stands_when_the_runs_end_is_written_late() {
    use plan2code_xsi_lib::reject::{reject, RejectReason};
    let w = World::new("late rejected");
    let s = w.start();
    w.run_now(&s, "p");
    let copy = without_its_end(&w, 1, true, true);
    let now = w.clock.now().with_timezone(&Utc);
    reject(&w.home, &copy, 1, RejectReason::WrongIdea, now).unwrap();
    // A run that is not over is left alone.
    ending::take_left_work_off(&w.home, &copy, &[1]).unwrap();
    assert!(w.record("p", 1).ending.is_none());
    ending::take_left_work_off(&w.home, &copy, &[]).unwrap();
    assert_eq!(w.ending(1).0, EndKind::Finished);
    let runs = load_runs(&w.home, "p").unwrap();
    assert_eq!(runs[&1].stack.place, Place::Rejected);
}

#[test]
fn quit_and_an_update_wait_for_what_the_window_is_at_work_on() {
    let w = World::new("window work");
    let s = w.start();
    assert!(!s.any_work());
    let approval = s.working("p");
    let hold = s.hold("p").unwrap();
    assert!(s.any_work() && !s.any_going());
    let run = s.door_status().run.expect("told to an update");
    assert_eq!(run.project, "p");
    assert!(run.window, "told apart from a run");
    drop(hold);
    assert!(s.any_work(), "the approval still goes");
    // Quit now gives it its moment too.
    let ends = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        drop(approval);
    });
    s.quit_runs(Duration::from_secs(20));
    assert!(!s.any_work());
    ends.join().unwrap();
    assert_eq!(s.door_status().run, None);
}

#[test]
fn a_run_whose_end_cannot_be_written_gives_its_place_back_later() {
    let w = World::new("disk full");
    // `line.json` cannot be replaced for a while, as on a full disk.
    let line = w.home.join("line.json");
    let aside = w.home.join("line.json.aside");
    let (from, to) = (line.clone(), aside.clone());
    w.pretend.on(
        "finalize",
        Arc::new(move |job: &StepJob, p: &Pretend| {
            std::fs::rename(&from, &to).unwrap();
            std::fs::create_dir(&from).unwrap();
            write(&from, "full", "");
            p.usual(job)
        }),
    );
    let s = w.start();
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    idle(&s);
    assert_eq!(s.shared.line.state().running.len(), 1, "it holds its place");
    let _ = s.tick();
    assert_eq!(s.shared.line.state().running.len(), 1);

    std::fs::remove_dir_all(&line).unwrap();
    std::fs::rename(&aside, &line).unwrap();
    s.tick().unwrap();
    assert!(
        s.shared.line.state().running.is_empty(),
        "its place is free"
    );
    assert!(w.record("p", 1).ending.is_some());
    w.pretend.acts.lock().unwrap().clear();
    // The same idea again: run 1 used it up.
    w.save("p", w.settings("pretend"));
    w.run_now(&s, "p");
    assert_eq!(w.ending(2).0, EndKind::Finished);
}

#[test]
fn a_run_found_on_a_server_stops_at_once() {
    // Pushed by the build, then by Finalize: each is looked at.
    for step in ["build", "finalize"] {
        let w = World::new(&format!("got out {step}"));
        let server = git_fixture::server(&format!("got out {step}"));
        w.person
            .git(&["remote", "add", "origin", &server.to_string_lossy()]);
        let push = |copy: &Path| {
            git(copy, &["push", "-q", "origin", "HEAD:refs/heads/oops"]);
        };
        if step == "build" {
            w.pretend.on_phase(
                2,
                Arc::new(move |_, copy: &Path| {
                    push(copy);
                    None
                }),
            );
        } else {
            w.pretend.on(
                "finalize",
                Arc::new(move |job: &StepJob, p: &Pretend| {
                    push(&job.folder);
                    p.usual(job)
                }),
            );
        }
        let s = w.start();
        w.run_now(&s, "p");
        let (kind, why) = w.ending(1);
        assert_eq!(kind, EndKind::BrokePartway, "{step}: {why}");
        assert!(why.starts_with(GOT_OUT_FIRST), "{step}: {why}");
        assert!(why.contains("oops"), "{step}: {why}");
        assert!(w.on_branch().is_empty(), "{step}");
        let finalized = w.pretend.names().contains(&"finalize".to_string());
        assert_eq!(finalized, step == "finalize", "no step after the build");
    }
}

#[cfg(windows)]
#[test]
fn a_failed_run_that_committed_through_a_junction_deletes_nothing_outside() {
    let w = World::new("junction run");
    let outside = folder("junction run outside");
    write(&outside, "file.txt", "real\n");
    let points = outside.clone();
    w.pretend.on_phase(
        2,
        Arc::new(move |_, copy: &Path| {
            if !copy.join("vendor").exists() {
                git_fixture::junction(&points, &copy.join("vendor"));
            }
            git(copy, &["add", "-A", "--", "vendor"]);
            git(
                copy,
                &["commit", "-q", "--allow-empty", "-m", "The agent's own"],
            );
            Some(BuildResult::Stopped {
                cause: "crash".into(),
                phase: 2,
                line: "The agent crashed in Phase 2.".into(),
                again: true,
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::BrokePartway);
    assert!(w.on_branch().is_empty());
    assert_eq!(
        std::fs::read_to_string(outside.join("file.txt")).unwrap_or_default(),
        "real\n"
    );
}

#[test]
fn a_run_that_waits_24_hours_is_cut_off_and_keeps_its_idea() {
    let w = World::new("cut off");
    let until = Utc::now() + Span::days(3);
    w.pretend.on(
        "plan",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "Your weekly limit is reached".into(),
                until: Some(until.with_timezone(&Local)),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert!(w.record("p", 1).ending.is_none());
    assert_eq!(s.shared.line.state().carrying.len(), 1);
    w.clock.advance(Span::hours(23));
    w.settle(&s);
    assert!(w.record("p", 1).ending.is_none());
    w.clock.advance(Span::hours(2));
    w.settle(&s);
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::CutOff);
    assert!(why.contains("24 hours"), "{why}");
    // A usage limit is never a failure of the idea: it is a leftover again.
    let leftovers = load_leftovers(&w.home, "p").unwrap();
    assert!(leftovers.leftovers.iter().any(|l| l.idea == PICK));
    assert!(!leftovers.ended.iter().any(|e| e.idea == PICK));
    assert_eq!(w.record("p", 1).failures.get("plan"), None);
}

/// The pretend agent in `name` works until the run is stopped.
fn until_stopped() -> Act {
    Arc::new(|_: &StepJob, pretend: &Pretend| {
        let halt = pretend.halt.lock().unwrap().clone().unwrap();
        wait_until("the stop", || halt.load(Ordering::SeqCst));
        StepEnd::of(Outcome::Stopped)
    })
}

#[test]
fn a_plan2code_loops_mark_keeps_the_tick_from_starting_a_run_until_it_goes() {
    use plan2code_app_lib::loop_mark::{LoopMark, MarkKind};
    let w = World::new("loop mark tick");
    let s = w.start();
    let console = folder("loop mark tick console");
    s.watch_loop_marks(console.clone());
    let mark = LoopMark::take_in(&console, &w.person.dir, MarkKind::Implementation).unwrap();

    // Run now waits in line: look after look starts nothing while the mark is held.
    s.run_now("p", true).unwrap();
    for _ in 0..3 {
        s.tick().unwrap();
        idle(&s);
    }
    assert!(s.shared.line.state().running.is_empty());
    assert!(w.pretend.names().is_empty(), "{:?}", w.pretend.names());
    assert!(load_runs(&w.home, "p").unwrap().is_empty());

    // The loop ends: the same press starts at the next look.
    drop(mark);
    w.settle(&s);
    assert!(!w.pretend.names().is_empty(), "the run never started");
    assert_eq!(load_runs(&w.home, "p").unwrap().len(), 1);
}

#[test]
fn an_answer_given_while_the_run_is_still_stopping_counts() {
    let w = World::new("stop answered at once");
    w.pretend.on("plan", until_stopped());
    let s = w.start();
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    wait_until("the plan step", || {
        w.pretend.names().contains(&"plan".to_string())
    });
    assert!(s.stop("p").unwrap());
    // No wait: the question is on screen as soon as Stop is pressed.
    s.answer_stop("p", None).unwrap();
    idle(&s);
    assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
}

#[test]
fn stop_during_the_setup_starts_no_step_and_an_early_answer_is_kept() {
    let mut w = World::new("stop in setup");
    w.quick_stop = true;
    w.pretend.hold_setup.store(true, Ordering::SeqCst);
    let s = w.start();
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    wait_until("the setup", || w.pretend.in_setup.load(Ordering::SeqCst));
    assert!(s.stop("p").unwrap());
    // The setup outlasts the wait: the answer is taken, and given later.
    s.answer_stop("p", Some(StopAnswer::WrongIdea)).unwrap();
    assert!(s.is_going("p"));
    w.pretend.hold_setup.store(false, Ordering::SeqCst);
    idle(&s);
    assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
    assert_eq!(w.record("p", 1).stop_answer, Some(StopAnswer::WrongIdea));
    assert_eq!(w.pretend.names(), Vec::<String>::new());
    assert!(s.shared.line.state().carrying.is_empty());

    // Carry on later goes through the whole setup again.
    w.pretend.hold_setup.store(true, Ordering::SeqCst);
    w.pretend.in_setup.store(false, Ordering::SeqCst);
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    wait_until("the setup", || w.pretend.in_setup.load(Ordering::SeqCst));
    assert!(s.stop("p").unwrap());
    w.pretend.hold_setup.store(false, Ordering::SeqCst);
    s.answer_stop("p", Some(StopAnswer::CarryOnLater)).unwrap();
    idle(&s);
    s.carry_on_now("p").unwrap();
    w.settle(&s);
    assert_eq!(w.ending(2).0, EndKind::Finished);
}

#[test]
fn a_project_folder_that_vanishes_ends_its_run_and_holds_up_no_other() {
    let w = World::new("vanished");
    let other = Repo::new("vanished other");
    other.write("src/notes.js", "export const notes = [];\n");
    other.write(".gitignore", "node_modules/\n");
    other.commit("The project");
    let away = w.person.dir.with_extension("away");
    let (from, to) = (w.person.dir.clone(), away.clone());
    w.pretend.on_phase(
        2,
        Arc::new(move |_, _: &Path| {
            std::fs::rename(&from, &to).unwrap();
            Some(BuildResult::Stopped {
                cause: "crash".into(),
                phase: 2,
                line: "The agent crashed in Phase 2.".into(),
                again: true,
            })
        }),
    );
    let s = w.start();
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    idle(&s);
    assert_eq!(w.ending(1).0, EndKind::BrokePartway);
    assert!(
        s.shared.line.state().running.is_empty(),
        "its place is free"
    );
    assert!(w.record("p", 1).work_left.is_some());

    // Another project goes on as if nothing happened.
    w.pretend.phase_acts.lock().unwrap().clear();
    w.save(
        "q",
        ProjectSettings {
            folder: other.dir.clone(),
            ..w.settings("pretend")
        },
    );
    s.run_now("q", true).unwrap();
    s.tick().unwrap();
    idle(&s);
    let ending = w.record("q", 1).ending.expect("the other run ended");
    assert_eq!(ending.kind, EndKind::Finished, "{}", ending.reason);

    // The folder is back: the next run first puts the old work aside.
    std::fs::rename(&away, &w.person.dir).unwrap();
    w.run_now(&s, "p");
    assert_eq!(w.ending(2).0, EndKind::Finished, "{:?}", w.ending(2));
    assert!(w.record("p", 1).work_left.is_none());
    assert_eq!(
        load_runs(&w.home, "p").unwrap()[&1].stack.place,
        Place::Failed
    );
    assert!(w
        .refs("refs/xsi/p/runs/1/")
        .contains(&"refs/xsi/p/runs/1/failed".to_string()));
    assert_eq!(w.on_branch(), finished_branch());
}

#[test]
fn run_now_asks_when_the_usage_limit_is_passed() {
    use plan2code_xsi_lib::line::Pressed;
    use plan2code_xsi_lib::usage::{remember, Usage, Window};
    let w = World::new("usage rule");
    let s = w.start();
    let used = Usage {
        windows: vec![Window {
            name: "week".into(),
            used_percent: Some(99.0),
            resets_at: Some(Utc::now() + Span::days(2)),
        }],
        ..Usage::default()
    };
    remember(&w.home, "pretend", &used, Utc::now());
    let asked = s.run_now("p", false).unwrap();
    assert!(
        matches!(&asked, Pressed::Ask(why) if why.contains("99")),
        "{asked:?}"
    );
    w.clock.advance(Span::days(3));
    assert_eq!(s.run_now("p", false).unwrap(), Pressed::InLine);
}

#[test]
fn a_scheduled_turn_over_the_usage_limit_waits_for_the_reset() {
    use plan2code_xsi_lib::usage::{remember, Usage, Window};
    let w = World::new("usage turn");
    let every_day = json!({
        "kind": "set-times",
        "days": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
        "times": ["09:00:00"],
    });
    w.save(
        "p",
        ProjectSettings {
            schedule: Some(serde_json::from_value(every_day).unwrap()),
            ..w.settings("pretend")
        },
    );
    let tomorrow = (Local::now() + Span::days(1)).date_naive();
    let at = |hour, minute| {
        tomorrow
            .and_hms_opt(hour, minute, 0)
            .unwrap()
            .and_local_timezone(Local)
            .unwrap()
    };
    w.clock.set(at(8, 59));
    let s = w.start();
    let used = Usage {
        windows: vec![Window {
            name: "week".into(),
            used_percent: Some(99.0),
            resets_at: Some(at(9, 5).with_timezone(&Utc)),
        }],
        ..Usage::default()
    };
    remember(&w.home, "pretend", &used, at(8, 59).with_timezone(&Utc));
    let look = |minutes: u32| {
        w.clock.set(at(9, minutes));
        s.tick().unwrap();
        idle(&s);
    };
    s.tick().unwrap();
    for minute in 0..5 {
        look(minute);
    }
    assert_eq!(s.shared.line.state().turns.len(), 1, "the turn came up");
    assert_eq!(w.pretend.names(), Vec::<String>::new(), "and waits");
    look(6);
    assert_eq!(w.ending(1).0, EndKind::Finished);
}

#[test]
fn a_stop_and_its_answer_outlive_xsi_quitting() {
    // In the setup, stopped, with or without an answer, when XSI quits.
    let quit_in_setup = |tag: &str, answer: Option<StopAnswer>| {
        let mut w = World::new(tag);
        w.quick_stop = true;
        w.pretend.hold_setup.store(true, Ordering::SeqCst);
        let s = w.start();
        s.run_now("p", true).unwrap();
        s.tick().unwrap();
        wait_until("the setup", || w.pretend.in_setup.load(Ordering::SeqCst));
        assert!(s.stop("p").unwrap());
        if answer.is_some() {
            s.answer_stop("p", answer).unwrap();
        }
        (w, s)
    };

    // The setup outlasts the quit: the next start knows the answer.
    let (w, old) = quit_in_setup("quit answered", Some(StopAnswer::WrongIdea));
    old.quit_runs(Duration::from_millis(50));
    assert!(w.record("p", 1).ending.is_none());
    let s = w.start();
    let saved = s.shared.line.state().carrying[0].clone();
    assert!(saved.on_request, "it would go on by itself");
    assert_eq!(saved.answer, Some(StopAnswer::WrongIdea));
    w.settle(&s);
    assert_eq!(w.record("p", 1).stop_answer, Some(StopAnswer::WrongIdea));
    assert!(s.shared.line.state().carrying.is_empty());
    assert_eq!(w.pretend.names(), Vec::<String>::new());
    w.pretend.hold_setup.store(false, Ordering::SeqCst);
    idle(&old);

    // Not answered: it waits for the answer and does not go on by itself.
    let (w, old) = quit_in_setup("quit unanswered", None);
    old.quit_runs(Duration::from_millis(50));
    let s = w.start();
    assert!(s.shared.line.state().carrying[0].on_request);
    w.settle(&s);
    assert!(s.shared.line.state().carrying[0].on_request);
    assert_eq!(w.pretend.names(), Vec::<String>::new());
    w.pretend.hold_setup.store(false, Ordering::SeqCst);
    idle(&old);

    // The setup ends while XSI waits to quit: the answer is given at once.
    let (w, s) = quit_in_setup("quit in time", Some(StopAnswer::WrongIdea));
    w.pretend.hold_setup.store(false, Ordering::SeqCst);
    s.quit_runs(Duration::from_secs(60));
    assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
    assert_eq!(w.record("p", 1).stop_answer, Some(StopAnswer::WrongIdea));
}

#[test]
fn a_run_whose_copy_vanished_still_has_its_commits_kept() {
    let w = World::new("copy gone");
    w.pretend.kill_at("build-2-before");
    {
        let s = w.start();
        s.run_now("p", true).unwrap();
        s.tick().unwrap();
        wait_until("the run to stop", || !s.is_going("p"));
    }
    let list = w.person.git(&["worktree", "list", "--porcelain"]);
    let copy = list
        .split("\n\n")
        .find(|one| one.contains("refs/heads/XSI"))
        .and_then(|one| one.lines().next()?.strip_prefix("worktree "))
        .unwrap_or_else(|| panic!("no copy in {list}"));
    // One folder can have two spellings (`/var` is `/private/var` on macOS).
    let real = |p: &Path| std::fs::canonicalize(p).unwrap();
    assert!(real(Path::new(copy)).starts_with(real(base())), "{copy}");
    std::fs::remove_dir_all(copy).unwrap();

    let s = w.start();
    w.settle(&s);
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::BrokePartway, "{why}");
    assert!(w.record("p", 1).work_left.is_some());
    w.run_now(&s, "p");
    assert_eq!(w.ending(2).0, EndKind::Finished, "{:?}", w.ending(2));
    assert!(w.record("p", 1).work_left.is_none());
    let kept = w
        .person
        .git(&["log", "--format=%s", "refs/xsi/p/runs/1/failed"]);
    assert!(kept.contains("Build part 1"), "{kept}");
}

#[test]
fn stop_asks_and_each_answer_ends_or_waits() {
    for (tag, answer) in [
        ("wrong idea", Some(StopAnswer::WrongIdea)),
        ("skipped", None),
        ("carry on later", Some(StopAnswer::CarryOnLater)),
    ] {
        let w = World::new(&format!("stop {tag}"));
        w.pretend.on("plan", until_stopped());
        let s = w.start();
        s.run_now("p", true).unwrap();
        s.tick().unwrap();
        wait_until("the plan step", || {
            w.pretend.names().contains(&"plan".to_string())
        });
        assert!(s.stop("p").unwrap());
        idle(&s);
        // The agent ended, the place is free, and the answer is asked.
        let line = s.shared.line.state();
        assert!(line.running.is_empty(), "{tag}");
        assert!(line.carrying[0].on_request, "{tag}");
        s.answer_stop("p", answer).unwrap();
        let leftovers = load_leftovers(&w.home, "p").unwrap();
        match answer {
            Some(StopAnswer::WrongIdea) => {
                assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
                assert!(leftovers
                    .ended
                    .iter()
                    .any(|e| e.idea == PICK && e.why == EndedWhy::RejectedWrongIdea));
                assert!(w.ideas().is_empty(), "{:?}", w.ideas());
            }
            None => {
                assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
                assert_eq!(w.record("p", 1).stop_answer, Some(StopAnswer::NotNow));
                assert!(leftovers.leftovers.iter().any(|l| l.idea == PICK));
                assert_eq!(w.ideas(), [PICK], "not built, so not used up");
            }
            Some(StopAnswer::CarryOnLater) => {
                // It waits to be asked, and carries on from the last
                // finished step once it is.
                w.pretend.acts.lock().unwrap().remove("plan");
                w.settle(&s);
                assert!(w.record("p", 1).ending.is_none());
                s.carry_on_now("p").unwrap();
                w.settle(&s);
                assert_eq!(w.ending(1).0, EndKind::Finished);
                assert_eq!(w.pretend.count("idea"), 1);
                assert_eq!(w.pretend.count("plan"), 2);
                // Not asked for 24 hours: Not now.
                let w = World::new("stop later unasked");
                w.pretend.on("plan", until_stopped());
                let s = w.start();
                s.run_now("p", true).unwrap();
                s.tick().unwrap();
                wait_until("the plan step", || {
                    w.pretend.names().contains(&"plan".to_string())
                });
                s.stop("p").unwrap();
                idle(&s);
                s.answer_stop("p", Some(StopAnswer::CarryOnLater)).unwrap();
                w.clock.advance(Span::hours(25));
                w.settle(&s);
                assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
                assert!(load_leftovers(&w.home, "p")
                    .unwrap()
                    .leftovers
                    .iter()
                    .any(|l| l.idea == PICK));
            }
            _ => unreachable!(),
        }
        assert!(s.shared.line.state().carrying.is_empty(), "{tag}");
    }
}

/* ------------------------------------------------------------- kills */

/// Kill the program at `point`, start it again, and let the run carry on.
fn killed_at(point: &str) -> World {
    let w = World::new(&format!("kill {point}"));
    w.pretend.kill_at(point);
    {
        let s = w.start();
        s.run_now("p", true).unwrap();
        s.tick().unwrap();
        // The run's thread dies at the point; the program is gone with it.
        wait_until("the run to stop", || !s.is_going("p"));
        assert!(
            w.pretend.kills.lock().unwrap().is_empty(),
            "{point} was not reached"
        );
        assert!(w.record("p", 1).ending.is_none(), "{point}");
    }
    // A fresh start: the line says the run was going, so it carries on.
    let s = w.start();
    assert_eq!(s.shared.line.state().carrying.len(), 1, "{point}");
    w.settle(&s);
    assert_eq!(
        w.ending(1).0,
        EndKind::Finished,
        "{point}: {:?}",
        w.ending(1)
    );
    w
}

#[test]
fn killed_in_a_planning_step_it_carries_on_from_the_last_finished_one() {
    for (point, step) in [
        ("idea", "idea"),
        ("pathfinder", "pathfinder"),
        ("plan", "plan"),
        ("marks-check-1", "marks-check"),
        ("document", "document"),
    ] {
        let w = killed_at(point);
        let names = w.pretend.names();
        // The step that was cut off went again; every other step ran once.
        for other in [
            "idea",
            "pathfinder",
            "plan",
            "marks-check",
            "document",
            "finalize",
        ] {
            let want = if other == step { 2 } else { 1 };
            assert_eq!(w.pretend.count(other), want, "{point}: {names:?}");
        }
        // The challenge of the pick was paid for once, unless the idea step
        // itself was cut off before asking was done.
        if step != "idea" {
            assert_eq!(w.pretend.count("challenge-"), 1, "{point}: {names:?}");
        }
        assert_eq!(w.on_branch(), finished_branch(), "{point}");
    }
}

#[test]
fn killed_in_a_build_phase_the_branch_holds_no_half_phase() {
    for point in [
        "build-2-before",
        "build-2-after-file",
        "build-2-after-commit",
    ] {
        let w = killed_at(point);
        // Phase 1 was built once, Phase 2 again; no step before was redone.
        assert_eq!(*w.pretend.built.lock().unwrap(), [1, 2], "{point}");
        assert_eq!(w.pretend.count("plan"), 1, "{point}");
        assert_eq!(w.on_branch(), finished_branch(), "{point}");
        let record = w.record("p", 1);
        match point {
            "build-2-after-file" => assert!(
                record.kept.iter().any(|r| r.contains("/unfinished/")),
                "{point}: {:?}",
                record.kept
            ),
            // The phase commit made just before the kill was not noted: it
            // left the branch, is kept, and the phase was built again.
            "build-2-after-commit" => assert!(
                record.kept.iter().any(|r| r.ends_with("/cut-off")),
                "{point}: {:?}",
                record.kept
            ),
            _ => {}
        }
    }
}

#[test]
fn killed_in_finalize_the_last_commit_or_the_rebuild_it_carries_on() {
    for (point, finalizes, ideas) in [("finalize", 2, 1), ("last-commit", 2, 1), ("rebuild", 1, 1)]
    {
        let w = killed_at(point);
        assert_eq!(w.pretend.count("finalize"), finalizes, "{point}");
        assert_eq!(w.pretend.count("idea"), ideas, "{point}");
        assert_eq!(*w.pretend.built.lock().unwrap(), [1, 2], "{point}");
        assert_eq!(w.on_branch(), finished_branch(), "{point}");
    }
}

#[test]
fn a_change_in_the_persons_folder_is_listed_in_every_part_of_the_run() {
    let w = World::new("outside all along");
    let person = w.person.dir.clone();
    w.pretend.on_phase(
        1,
        Arc::new(move |_, _| {
            std::fs::write(person.join("in-build.txt"), "x").unwrap();
            None
        }),
    );
    let person = w.person.dir.clone();
    w.pretend.on(
        "finalize",
        Arc::new(move |job, pretend| {
            std::fs::write(person.join("in-finalize.txt"), "x").unwrap();
            pretend.usual(job)
        }),
    );
    // Changed before the run: not the run's.
    std::fs::write(w.person.dir.join("before.txt"), "x").unwrap();
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    let listed = w.record("p", 1).outside;
    assert_eq!(listed.len(), 2, "{listed:?}");
    assert!(listed[0].contains("During the build step: in-build.txt"));
    assert!(listed[1].contains("During the finalize step: in-finalize.txt"));
}

/// The door's answer to `ask` for a choice made after the planning steps.
fn ask_late(pretend: &Pretend, folder: &Path, question: &str) -> (i32, String) {
    let door = pretend.door.lock().unwrap().clone().expect("the door");
    let file = format!("{}/late.json", plan2code_xsi_lib::run::XSI_SPEC_DIR);
    write(
        folder,
        &file,
        &json!({"step":"build","question":question,"options":["yes","no"],"pick":"yes","reasons":["simple"],"mark":"Unsure"}).to_string(),
    );
    let env = [
        ("XSI_DOOR", door.url.as_str()),
        ("XSI_KEY", door.key.as_str()),
    ];
    node(&door.tool, &["ask", &file], folder, &env)
}

#[test]
fn a_choice_is_challenged_in_the_build_and_in_finalize_also_after_a_restart() {
    let w = World::new("late challenges");
    let pretend = Arc::downgrade(&w.pretend);
    let answers = Arc::new(Mutex::new(Vec::new()));
    let noted = Arc::clone(&answers);
    w.pretend.on_phase(
        1,
        Arc::new(move |_, copy| {
            let pretend = pretend.upgrade().unwrap();
            noted
                .lock()
                .unwrap()
                .push(ask_late(&pretend, copy, "Cache it?"));
            None
        }),
    );
    let noted = Arc::clone(&answers);
    let finalize: Act = Arc::new(move |job, pretend| {
        noted
            .lock()
            .unwrap()
            .push(ask_late(pretend, &job.folder, "Name it so?"));
        pretend.usual(job)
    });
    for name in ["finalize", "finalize-2"] {
        w.pretend.on(name, Arc::clone(&finalize));
    }
    // XSI starts again with the build behind it.
    w.pretend.kill_at("finalize");
    {
        let s = w.start();
        s.run_now("p", true).unwrap();
        s.tick().unwrap();
        wait_until("the run to stop", || !s.is_going("p"));
    }
    let s = w.start();
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    let answers = answers.lock().unwrap();
    assert_eq!(answers.len(), 2);
    for (code, said) in answers.iter() {
        assert_eq!(*code, 0, "{said}");
        assert!(said.contains("reaches more people"), "{said}");
    }
}

/* ------------------------------------------------------------- limits */

#[test]
fn a_step_that_fails_twice_then_works_goes_one_strength_up_each_time() {
    let w = World::new("twice");
    for name in ["document", "document-2"] {
        w.pretend.on(
            name,
            Arc::new(|_: &StepJob, _: &Pretend| {
                StepEnd::of(Outcome::Crashed(
                    "The agent exited without saying it was done.".into(),
                ))
            }),
        );
    }
    let mut settings = w.settings("pretend");
    settings.strengths.document = Strength::Thrifty;
    w.save("p", settings);
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    let strengths: Vec<Strength> = w
        .pretend
        .jobs
        .lock()
        .unwrap()
        .iter()
        .filter(|(n, _)| n.starts_with("document"))
        .map(|(_, s)| *s)
        .collect();
    assert_eq!(
        strengths,
        [Strength::Thrifty, Strength::Balanced, Strength::Best]
    );
    let prompts = w.pretend.prompts.lock().unwrap();
    assert!(prompts["document-2"].contains("This is another try of this step"));
    assert!(prompts["document-3"].contains("The agent exited without saying it was done."));
    assert!(!prompts["document"].contains("another try"));
    assert_eq!(w.record("p", 1).failures["document"], 2);
}

#[test]
fn a_limit_with_an_end_comes_back_first_two_minutes_after_it() {
    let w = World::new("limit ends");
    let until = w.clock.now() + Span::hours(2);
    w.pretend.on(
        "pathfinder",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "You've hit your limit".into(),
                until: Some(until),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let line = s.shared.line.state();
    assert_eq!(line.limits[0].agent, "pretend");
    assert_eq!(line.limits[0].until, Some(until.with_timezone(&Utc)));
    assert_eq!(
        line.carrying[0].until,
        Some(until.with_timezone(&Utc) + Span::minutes(2))
    );
    assert!(line.running.is_empty());
    // Run now on the agent at its limit is refused and says when it is back.
    w.pretend.acts.lock().unwrap().remove("pathfinder");
    w.clock.advance(Span::minutes(121));
    w.settle(&s);
    assert!(w.record("p", 1).ending.is_none());
    w.clock.advance(Span::minutes(2));
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished);
    assert_eq!(w.pretend.count("pathfinder"), 2);
    assert_eq!(w.pretend.count("idea"), 1);
    // A limit is no failure of the step.
    assert_eq!(w.record("p", 1).failures.get("pathfinder"), None);
}

#[test]
fn a_limit_with_no_end_is_checked_every_few_hours() {
    let w = World::new("limit no end");
    w.pretend.on(
        "plan",
        Arc::new(|_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "Out of credits".into(),
                until: None,
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert!(s.shared.line.state().limits[0].until.is_none());
    w.clock.advance(Span::hours(1));
    w.settle(&s);
    assert_eq!(w.pretend.probes.load(Ordering::SeqCst), 0);
    // Due: the agent does not answer yet.
    w.clock.advance(Span::hours(3));
    w.settle(&s);
    wait_until("the small check", || {
        w.pretend.probes.load(Ordering::SeqCst) >= 1
    });
    assert_eq!(s.shared.line.state().limits.len(), 1);
    // Not due again an hour later; three hours later it answers.
    w.pretend.acts.lock().unwrap().remove("plan");
    w.pretend.probe_answers.store(true, Ordering::SeqCst);
    w.clock.advance(Span::hours(1));
    w.settle(&s);
    assert_eq!(w.pretend.probes.load(Ordering::SeqCst), 1);
    w.clock.advance(Span::hours(3));
    w.settle(&s);
    wait_until("the small check", || {
        w.pretend.probes.load(Ordering::SeqCst) >= 2
    });
    // It answered: the limit goes on the check's own thread.
    wait_until("the end of the limit", || {
        s.shared.line.state().limits.is_empty()
    });
    w.settle(&s);
    assert_eq!(
        w.ending(1).0,
        EndKind::Finished,
        "{:?}",
        s.shared.line.state()
    );
}

#[test]
fn two_quick_exits_from_an_agent_that_names_no_limit_wait_30_minutes() {
    let mut w = World::new("quick exits");
    w.knows_limit = false;
    let quick: Act = Arc::new(|_: &StepJob, _: &Pretend| StepEnd {
        outcome: Outcome::Crashed("The agent exited without saying it was done.".into()),
        said: None,
        usage: None,
        last_words: Some("Credits exhausted for this month".into()),
    });
    w.pretend.on("idea", Arc::clone(&quick));
    w.pretend.on("idea-2", quick);
    let s = w.start();
    w.run_now(&s, "p");
    let line = s.shared.line.state();
    assert_eq!(line.limits.len(), 1, "{line:?}");
    assert_eq!(line.limits[0].said, "Credits exhausted for this month");
    let until = line.limits[0].until.unwrap();
    let wait = until - Utc::now();
    assert!(
        wait > Span::minutes(28) && wait <= Span::minutes(30),
        "{wait}"
    );
    // The first quick exit counted as a failure; the second was the limit.
    assert_eq!(w.record("p", 1).failures["idea"], 1);
    w.clock
        .set((until + Span::minutes(3)).with_timezone(&Local));
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.pretend.count("idea"), 3);

    // An agent whose entry names its limit messages showed none: a crash,
    // tried again at once.
    let w = World::new("quick exits known");
    let quick: Act = Arc::new(|_: &StepJob, _: &Pretend| {
        StepEnd::of(Outcome::Crashed("The agent exited.".into()))
    });
    w.pretend.on("idea", Arc::clone(&quick));
    w.pretend.on("idea-2", quick);
    let s = w.start();
    w.run_now(&s, "p");
    assert!(s.shared.line.state().limits.is_empty());
    assert_eq!(w.ending(1).0, EndKind::Finished);
}

#[test]
fn a_limit_on_one_agent_holds_back_only_its_projects() {
    let w = World::new("two agents");
    let other = Repo::new("two agents other");
    w.save(
        "q",
        ProjectSettings {
            folder: other.dir.clone(),
            ..w.settings("pretend-two")
        },
    );
    let until = w.clock.now() + Span::hours(5);
    w.pretend.on(
        "plan",
        Arc::new(move |job: &StepJob, p: &Pretend| {
            if job.folder.ends_with("q") {
                p.usual(job)
            } else {
                StepEnd::of(Outcome::AtLimit {
                    message: "limit".into(),
                    until: Some(until),
                })
            }
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(s.shared.line.state().limits[0].agent, "pretend");
    // q's agent is another: it runs while p waits.
    w.run_now(&s, "q");
    let q = RunRecord::load(&w.home, "q", 1).unwrap().unwrap();
    assert_eq!(q.ending.unwrap().kind, EndKind::Finished);
    assert!(w.record("p", 1).ending.is_none());
    // Run now on p's agent is refused while it is at its limit.
    let pressed = s.run_now("p", true).unwrap();
    assert!(
        matches!(&pressed, plan2code_xsi_lib::line::Pressed::Refused(_)),
        "{pressed:?}"
    );
}

#[test]
fn the_time_limit_ends_the_run_and_leaves_out_waiting() {
    let w = World::new("time");
    // The default limit.
    assert_eq!(w.settings("pretend").limits.hours, 6);
    // Pathfinder takes four hours, then the agent is at its limit for two
    // hours; once back, Plan takes two and a half more.
    let clock = Arc::clone(&w.clock);
    let run_dir = w.home.join("projects").join("p").join("runs").join("1");
    let busy = move |minutes: i64| {
        for _ in 0..minutes * 2 {
            clock.advance(Span::seconds(30));
            // The work clock looks on a thread of its own and leaves out a
            // gap longer than a sleep's: wait until it has seen this time, so
            // a slow disk never makes busy time look like sleep.
            let now = clock.now().with_timezone(&Utc);
            let until = std::time::Instant::now() + Duration::from_millis(500);
            while WorkClock::load(&run_dir).last.is_none_or(|last| last < now)
                && std::time::Instant::now() < until
            {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    };
    let pathfinder_busy = busy.clone();
    w.pretend.on(
        "pathfinder",
        Arc::new(move |job: &StepJob, p: &Pretend| {
            pathfinder_busy(240);
            p.usual(job)
        }),
    );
    let until = w.clock.now() + Span::minutes(245);
    w.pretend.on(
        "plan",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            StepEnd::of(Outcome::AtLimit {
                message: "limit".into(),
                until: Some(until),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let counted = WorkClock::load(&w.record("p", 1).dir(&w.home)).counted_secs;
    assert!((14_300.0..14_900.0).contains(&counted), "{counted}");
    // Two hours of waiting do not count.
    w.clock.advance(Span::hours(2));
    w.pretend.on(
        "plan-2",
        Arc::new(move |_: &StepJob, _: &Pretend| {
            busy(150);
            done()
        }),
    );
    w.settle(&s);
    let (kind, why) = w.ending(1);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(why.contains("time limit of 6 hours"), "{why}");
    assert!(w.on_branch().is_empty());
    let record = w.record("p", 1);
    assert!(
        (21_600.0..23_500.0).contains(&record.worked_secs),
        "{}",
        record.worked_secs
    );
}

#[test]
fn a_run_that_was_going_when_xsi_started_waits_to_carry_on() {
    let w = World::new("restart");
    w.pretend.kill_at("plan");
    {
        let s = w.start();
        s.run_now("p", true).unwrap();
        s.tick().unwrap();
        wait_until("the run to stop", || !s.is_going("p"));
    }
    let s = w.start();
    let line = s.shared.line.state();
    assert!(line.running.is_empty());
    assert_eq!(line.carrying[0].run, Some(1));
    // Carrying on, it is first in line and goes on from Plan.
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished);
    assert_eq!(w.pretend.count("pathfinder"), 1);
    assert_eq!(w.pretend.count("plan"), 2);
}

/* ------------------------------------------------ versions (Phase 14) */

#[test]
fn xsi_and_the_skills_on_other_versions_start_no_run_until_they_are_level() {
    use plan2code_xsi_lib::update::XSI_VERSION;
    let w = World::new("versions differ");
    let s = w.start();
    s.compare_versions(Arc::new(|| Some("0.0.1".to_string())));
    let differ = s.versions_differ().expect("the versions differ");
    assert_eq!(differ.xsi, XSI_VERSION);
    assert_eq!(differ.skills, "0.0.1");
    s.run_now("p", true).unwrap();
    w.settle(&s);
    assert!(w.pretend.names().is_empty(), "{:?}", w.pretend.names());
    assert!(s.shared.line.state().running.is_empty());
    assert!(RunRecord::load(&w.home, "p", 1).unwrap().is_none());
    // An unreadable skills version holds nothing back.
    s.compare_versions(Arc::new(|| None));
    assert!(s.versions_differ().is_none());
    s.compare_versions(Arc::new(|| Some("0.0.1".to_string())));
    w.settle(&s);
    assert!(w.pretend.names().is_empty());
    // Level again: the run that waited in line goes.
    s.compare_versions(Arc::new(|| Some(XSI_VERSION.to_string())));
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished);
}

#[test]
fn a_run_going_goes_on_when_the_versions_differ_and_the_door_tells_its_step() {
    let w = World::new("versions differ going");
    w.pretend.on("plan", until_stopped());
    let s = w.start();
    assert_eq!(s.door_status().run, None);
    assert!(!s.door_status().draining);
    s.run_now("p", true).unwrap();
    s.tick().unwrap();
    wait_until("the plan step", || {
        w.pretend.names().contains(&"plan".to_string())
    });
    let status = s.door_status();
    let run = status.run.expect("a run is going");
    assert_eq!(run.project, "p");
    // The step as the line keeps it, as the app's busy call tells it.
    let going = s.shared.line.state().running[0].clone();
    assert!(!run.step.is_empty());
    assert_eq!(run.step, going.step);
    assert_eq!(run.started, going.started);
    assert!(run.started <= Utc::now());
    assert!(!status.draining);
    // Other versions start nothing more, and stop nothing going.
    s.compare_versions(Arc::new(|| Some("0.0.1".to_string())));
    s.tick().unwrap();
    assert!(s.is_going("p"));
    // Quit now, as the door's quit-now does: the run waits to carry on.
    s.quit_runs(Duration::from_secs(20));
    assert!(!s.any_going());
    let status = s.door_status();
    assert_eq!(status.run, None);
    assert!(status.draining);
    let line = s.shared.line.state();
    assert_eq!(line.carrying[0].project, "p");
}

#[test]
fn keep_running_takes_back_the_doors_wait_and_never_the_persons_quit() {
    let w = World::new("keep running");
    let s = w.start();
    // The door's finish-then-quit: no run starts while the update waits.
    s.drain_for_door();
    assert!(s.door_status().draining);
    s.run_now("p", true).unwrap();
    w.settle(&s);
    assert!(w.pretend.names().is_empty(), "{:?}", w.pretend.names());
    // keep-running: the run that waited in line goes.
    s.undrain();
    assert!(!s.is_draining());
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished);
    // Quit pressed in the window stays, whatever the door asks and takes back.
    s.drain();
    s.drain_for_door();
    s.undrain();
    assert!(s.is_draining());
    assert!(s.door_status().draining);
}

#[test]
fn no_run_starts_while_xsis_own_update_is_on_its_way() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let w = World::new("updating");
    let s = w.start();
    assert!(!s.is_updating());
    let going = Arc::new(AtomicBool::new(true));
    let read = going.clone();
    s.updating_by(Arc::new(move || read.load(Ordering::SeqCst)));
    s.run_now("p", true).unwrap();
    w.settle(&s);
    assert!(w.pretend.names().is_empty(), "{:?}", w.pretend.names());
    assert!(s.shared.line.state().running.is_empty());
    // The helper ended with XSI still running: the run that waited goes.
    going.store(false, Ordering::SeqCst);
    w.settle(&s);
    assert_eq!(w.ending(1).0, EndKind::Finished);
}

#[test]
fn a_weekend_asleep_after_a_limit_ended_does_not_cut_the_run_off() {
    let w = World::new("asleep after limit");
    let until = w.clock.now() + Span::hours(3);
    w.pretend.on_phase(
        2,
        Arc::new(move |_, _: &Path| {
            Some(BuildResult::AtLimit {
                phase: 2,
                message: "You've hit your session limit".into(),
                until: Some(until),
            })
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    w.pretend.phase_acts.lock().unwrap().clear();
    w.clock.advance(Span::hours(64));
    w.settle(&s);
    let ending = w.record("p", 1).ending.unwrap();
    assert_eq!(ending.kind, EndKind::Finished, "{ending:?}");
}

/// Pathfinder's first try leaves out the plan draft; the second does `then`.
fn pathfinder_repaired(tag: &str, then: impl Fn(&Path) + Send + Sync + 'static) {
    let w = World::new(tag);
    w.pretend.on(
        "pathfinder",
        Arc::new(|job: &StepJob, _: &Pretend| {
            write_pathfinder(&job.folder);
            let draft = format!("specs/{FEATURE}/PLAN-DRAFT-20261218.md");
            std::fs::remove_file(job.folder.join(draft)).unwrap();
            done()
        }),
    );
    w.pretend.on(
        "pathfinder-2",
        Arc::new(move |job: &StepJob, _: &Pretend| {
            then(&job.folder);
            done()
        }),
    );
    let s = w.start();
    w.run_now(&s, "p");
    let ending = w.record("p", 1).ending.unwrap();
    assert_eq!(ending.kind, EndKind::Finished, "{ending:?}");
}

#[test]
fn a_second_pathfinder_try_may_complete_the_folder_of_the_first() {
    pathfinder_repaired("pathfinder same folder", |copy| {
        write(
            copy,
            &format!("specs/{FEATURE}/PLAN-DRAFT-20261218.md"),
            "# Plan draft\n\n**Status:** Phase 3 Complete - Resume at Phase 4\n\nWritten by plan2code-0-pathfinder.\n",
        );
    });
}

#[test]
fn failed_tries_count_for_one_phase_and_not_for_the_whole_build() {
    let w = World::new("each phase fails once");
    w.pretend.phases.store(3, Ordering::SeqCst);
    for n in 1..=3u32 {
        let failed = Arc::new(AtomicBool::new(false));
        w.pretend.on_phase(
            n,
            Arc::new(move |_, _: &Path| {
                (!failed.swap(true, Ordering::SeqCst)).then(|| BuildResult::Stopped {
                    cause: "crash".into(),
                    phase: n,
                    line: format!("The agent crashed in Phase {n}."),
                    again: true,
                })
            }),
        );
    }
    let s = w.start();
    w.run_now(&s, "p");
    let ending = w.record("p", 1).ending.unwrap();
    assert_eq!(ending.kind, EndKind::Finished, "{ending:?}");
}
