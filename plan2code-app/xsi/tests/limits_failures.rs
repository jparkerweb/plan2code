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
use std::time::Duration;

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
use plan2code_xsi_lib::rebuild::{load_runs, Place};
use plan2code_xsi_lib::repair::RepairAgent;
use plan2code_xsi_lib::run::answers::{self, Desk};
use plan2code_xsi_lib::run::ending::{EndKind, StopAnswer};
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
use plan2code_xsi_lib::scheduler::{Agents, RunTiming, Scheduler, Shared};
use plan2code_xsi_lib::settings::{save_project, ProjectSettings};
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
    ) -> Option<Box<dyn RepairAgent>> {
        None
    }

    fn probe(&self, _agent: &str) -> bool {
        self.pretend.probes.fetch_add(1, Ordering::SeqCst);
        self.pretend.probe_answers.load(Ordering::SeqCst)
    }

    fn checkpoint(&self, point: &str) {
        self.pretend.maybe_die(point);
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
            s.wait_idle();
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
    let s = w.start();
    w.run_now(&s, "p");
    assert_eq!(w.ending(1).0, EndKind::Finished, "{:?}", w.ending(1));
    assert_eq!(w.on_branch(), finished_branch());
    let record = w.record("p", 1);
    assert!(record.build.final_commit.is_some());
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
            "finalize"
        ]
    );
    let line = s.shared.line.state();
    assert!(
        line.running.is_empty() && line.carrying.is_empty(),
        "{line:?}"
    );
    assert!(record.worked_secs >= 0.0);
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
    assert_eq!(w.record("p", 1).failures["build"], 3);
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
        while !halt.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }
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
        s.wait_idle();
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
    while !w.pretend.names().contains(&"plan".to_string()) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(s.stop("p").unwrap());
    // No wait: the question is on screen as soon as Stop is pressed.
    s.answer_stop("p", None).unwrap();
    s.wait_idle();
    assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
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
        while !w.pretend.names().contains(&"plan".to_string()) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(s.stop("p").unwrap());
        s.wait_idle();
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
            }
            None => {
                assert_eq!(w.ending(1).0, EndKind::StoppedByYou);
                assert_eq!(w.record("p", 1).stop_answer, Some(StopAnswer::NotNow));
                assert!(leftovers.leftovers.iter().any(|l| l.idea == PICK));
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
                while !w.pretend.names().contains(&"plan".to_string()) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                s.stop("p").unwrap();
                s.wait_idle();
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
        while s.is_going("p") {
            std::thread::sleep(Duration::from_millis(5));
        }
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
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(w.pretend.probes.load(Ordering::SeqCst), 1);
    assert_eq!(s.shared.line.state().limits.len(), 1);
    // Not due again an hour later; three hours later it answers.
    w.pretend.acts.lock().unwrap().remove("plan");
    w.pretend.probe_answers.store(true, Ordering::SeqCst);
    w.clock.advance(Span::hours(1));
    w.settle(&s);
    assert_eq!(w.pretend.probes.load(Ordering::SeqCst), 1);
    w.clock.advance(Span::hours(3));
    w.settle(&s);
    while w.pretend.probes.load(Ordering::SeqCst) < 2 {
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_millis(100));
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
        while s.is_going("p") {
            std::thread::sleep(Duration::from_millis(5));
        }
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
    while !w.pretend.names().contains(&"plan".to_string()) {
        std::thread::sleep(Duration::from_millis(5));
    }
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
