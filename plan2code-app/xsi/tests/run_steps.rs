//! A run from its goals to documented phases (Phase 7), with a pretend agent
//! that writes small files for each step, XSI's real door and `xsi.mjs`, and
//! Plan2Code's own scripts (assembled from the repository's sources) as the
//! checks.

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use git_fixture::{base, folder, git, Repo};
use plan2code_app_lib::agents::{Agent, CustomAgent};
use plan2code_app_lib::models::StrengthRow;
use plan2code_xsi_lib::agent_entry::Unattended;
use plan2code_xsi_lib::agent_runner::{Outcome, RunContext, RunningJob, Timing};
use plan2code_xsi_lib::clock::{Clock, SystemClock};
use plan2code_xsi_lib::door::{install_tool, Door};
use plan2code_xsi_lib::line::{LineBook, Settings, World as LineWorld};
use plan2code_xsi_lib::run::answers::{self, Challenges, Desk, Group, JoinedRow, Verdict, Weight};
use plan2code_xsi_lib::run::idea::{self, load_leftovers, IdeaFile, NOTE_HEADINGS};
use plan2code_xsi_lib::run::prompts::{resolve_models, Models, RULES_FILE};
use plan2code_xsi_lib::run::record::{EndKind, RunRecord};
use plan2code_xsi_lib::run::steps::{
    Announce, Drive, Reached, RunnerSteps, StepAgent, StepEnd, StepJob,
};
use plan2code_xsi_lib::run::{Skills, Step};
use plan2code_xsi_lib::settings::{AppSettings, Limits, ProjectSettings};
use serde_json::json;

const FEATURE: &str = "share-notes";
const GOAL: &str = "Make notes easier to share with other hikers";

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
            let web = root.join(skill).join("web-console");
            std::fs::create_dir_all(&web).unwrap();
            std::fs::copy(
                src.join("web-console/spec-files.mjs"),
                web.join("spec-files.mjs"),
            )
            .unwrap();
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
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
    )
}

fn write(dir: &Path, file: &str, text: &str) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/* ------------------------------------------------------ the step files */

fn test(pass: bool) -> serde_json::Value {
    json!({ "pass": pass, "why": "checked against the project" })
}

fn idea_entry(
    text: &str,
    source: &str,
    goal: &str,
    pass_goal: bool,
    files: &[&str],
) -> serde_json::Value {
    json!({
        "text": text,
        "source": source,
        "goal": goal,
        "tests": {
            "servesGoal": test(pass_goal),
            "someoneNotices": test(true),
            "canBeChecked": test(true),
            "notInLog": test(true),
            "nothingOffLimits": test(true),
        },
        "gain": "large for its size",
        "files": files,
        "lostBecause": if text.starts_with("Share") { "" } else { "a smaller gain" },
        "cutForLater": "",
    })
}

fn idea_note() -> String {
    NOTE_HEADINGS
        .iter()
        .map(|h| format!("{h}\n\nSome words.\n"))
        .collect::<Vec<_>>()
        .join("\n")
}

const PICK: &str = "Share a note by link";

/// What the idea step writes: three ideas, the pick, its challenge.
fn write_idea(folder: &Path, pick: Option<(&str, &[&str])>, challenge: Option<u32>) {
    let (goal, files) = pick.unwrap_or((GOAL, &["src/share.js"]));
    let ideas = vec![
        idea_entry(PICK, "person", goal, true, files),
        idea_entry(
            "Export notes to CSV",
            "agent",
            GOAL,
            true,
            &["src/export.js"],
        ),
        idea_entry(
            "Show a random hiking joke",
            "person",
            "",
            false,
            &["src/jokes.js"],
        ),
    ];
    let file = json!({
        "ideas": ideas,
        "pick": pick.map(|_| PICK),
        "challenge": challenge,
        "nothingWorthDoing": if pick.is_none() { json!("No idea serves a goal and can be checked.") } else { json!(null) },
    });
    write(folder, idea::IDEA_JSON, &file.to_string());
    write(folder, idea::IDEA_MD, &idea_note());
}

/// A cleared map and a plan draft, made with Pathfinder's own script.
fn write_pathfinder(folder: &Path, feature: &str) {
    let pf = skills()
        .script("plan2code-0-pathfinder", "pathfinder.mjs")
        .unwrap();
    let spec = format!("specs/{feature}");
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
    write(
        folder,
        &format!("{spec}/ANSWERS.md"),
        "# Answers\n\n## Choices\n\n| Step | Question | Answer | Why | Check this |\n| --- | --- | --- | --- | --- |\n| pathfinder | How long does a link last? | a week | short is safer | hard to undo, not challenged |\n| pathfinder | What is the command called? | share | short | |\n\n## Routine\n\n| Step | Question | Answer | Why |\n| --- | --- | --- | --- |\n| pathfinder | Use the terminal? | yes | rule 1 |\n",
    );
}

const COMPLETE_DRAFT: &str = "# Plan draft: share\n\n**Status:** Complete\n\n## 1. Executive Summary\n\nShare notes by link.\n\n## 2. Requirements\n\n### 2.1 Functional\n\n- FR-1: a link opens the note.\n\n### 2.4 Out of scope\n\n- Groups.\n\n## 3. Tech Stack\n\nNode.\n\n## 4. Architecture\n\nOne file.\n\n## 5. Implementation Phases\n\n### Phase 1: Links\n\nCovers FR-1.\n\n## 6. Risks and Mitigations\n\nNone.\n\n## 7. Success Criteria\n\nA link works.\n\n## 9. Assumptions\n\nNone.\n\n<!-- METRICS_JSON {\"phases\": 1} -->\n";

fn write_plan(folder: &Path) {
    write(
        folder,
        &format!("specs/{FEATURE}/PLAN-DRAFT-20261218.md"),
        COMPLETE_DRAFT,
    );
}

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

/* -------------------------------------------------------- the pretend */

/// What the pretend agent does for one start; `None` falls back to the
/// scenario's usual behavior.
type Act = Arc<dyn Fn(&StepJob, &World) -> StepEnd + Send + Sync>;

/// What the pretend agent can reach: the door's address and the run's key,
/// and `xsi.mjs`.
struct World {
    tool: PathBuf,
    door: String,
    key: String,
}

impl World {
    fn xsi(&self, folder: &Path, args: &[&str]) -> (i32, String) {
        node(
            &self.tool,
            args,
            folder,
            &[("XSI_DOOR", &self.door), ("XSI_KEY", &self.key)],
        )
    }

    /// Write a choice file, have it challenged, decide it.
    fn challenge(&self, folder: &Path, question: &str, verdict: &str) -> (u32, String) {
        let file = format!("{}/choice.json", plan2code_xsi_lib::run::XSI_SPEC_DIR);
        write(
            folder,
            &file,
            &json!({"step":"idea","question":question,"options":["share by link","export"],"pick":"share by link","reasons":["serves the goal"],"mark":"changes what people see or do"}).to_string(),
        );
        let (code, said) = self.xsi(folder, &["ask", &file]);
        assert_eq!(code, 0, "{said}");
        let number: u32 = said
            .split_whitespace()
            .nth(1)
            .and_then(|n| n.parse().ok())
            .unwrap_or_else(|| panic!("no number in {said}"));
        if said.contains("not challenged") {
            return (number, said);
        }
        let (code, saved) = self.xsi(
            folder,
            &[
                "decide",
                &number.to_string(),
                verdict,
                "share by link",
                "it serves the goal best",
            ],
        );
        assert_eq!(code, 0, "{saved}");
        (number, said)
    }
}

struct Pretend {
    world: World,
    acts: Mutex<BTreeMap<String, Act>>,
    jobs: Mutex<Vec<StepJob>>,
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

impl Pretend {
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

    fn job(&self, name: &str) -> StepJob {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .find(|j| j.name == name)
            .cloned()
            .unwrap_or_else(|| panic!("no job {name}"))
    }

    /// The usual behavior of each step.
    fn usual(&self, job: &StepJob) -> StepEnd {
        let f = job.folder.as_path();
        let name = job.name.as_str();
        if name.starts_with("challenge-") {
            return said("STRENGTH: some ARGUMENT: The export reaches more people. BETTER: Export notes to CSV");
        }
        match name {
            "idea" => {
                let (number, _) =
                    self.world
                        .challenge(f, "Which idea does this run build?", "kept");
                write(
                    f,
                    "specs/_xsi/ANSWERS.md",
                    &format!("## Choices\n\n| Step | Question | Answer | Why | Check this |\n| --- | --- | --- | --- | --- |\n| idea | Which idea does this run build? | {PICK} | serves the goal | changes what people see or do, challenge {number} |\n"),
                );
                write_idea(f, Some((GOAL, &["src/share.js"])), Some(number));
                done()
            }
            "pathfinder" => {
                write_pathfinder(f, FEATURE);
                done()
            }
            "plan" => {
                write_plan(f);
                done()
            }
            "marks-check-1" | "marks-check-2" => said("NONE"),
            "document" | "document-2" => {
                write_document(f, 2);
                done()
            }
            other => StepEnd::of(Outcome::Crashed(format!(
                "the pretend agent has nothing for {other}"
            ))),
        }
    }
}

impl StepAgent for Pretend {
    fn tool(&self) -> PathBuf {
        self.world.tool.clone()
    }

    fn run(&self, job: &StepJob) -> StepEnd {
        self.jobs.lock().unwrap().push(job.clone());
        let act = self.acts.lock().unwrap().get(&job.name).cloned();
        match act {
            Some(act) => act(job, &self.world),
            None => self.usual(job),
        }
    }
}

/* -------------------------------------------------------- the scenario */

struct Run {
    home: PathBuf,
    copy: Repo,
    person: Repo,
    /// Kept open for the run.
    _door: Arc<Door>,
    desk: Arc<Desk>,
    /// The run's id at the door.
    id: String,
    agent: Arc<Pretend>,
    settings: ProjectSettings,
    models: Models,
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

fn pretend_entry() -> Agent {
    Agent::Custom(CustomAgent {
        id: "pretend".into(),
        name: "Pretend agent".into(),
        command: "pretend".into(),
        args: vec!["{prompt}".into()],
        prompt: String::new(),
        bypass_args: vec![],
        model_args: vec![],
        models: vec![],
    })
}

impl Run {
    fn new(tag: &str) -> Run {
        let home = folder(&format!("{tag} home"));
        let copy = Repo::new(&format!("{tag} copy"));
        // The branch XSI makes the copy on.
        copy.git(&["checkout", "-q", "-b", "XSI"]);
        let person = Repo::new(&format!("{tag} person"));
        let door = Door::start().unwrap();
        let desk = Arc::new(Desk::default());
        answers::connect(&door, Arc::clone(&desk));
        let keys = door.open_run(tag);
        let tool = install_tool(&home).unwrap();
        let agent = Arc::new(Pretend {
            world: World {
                tool,
                door: door.url(),
                key: keys.agent.clone(),
            },
            acts: Mutex::new(BTreeMap::new()),
            jobs: Mutex::new(Vec::new()),
        });
        let settings = ProjectSettings {
            folder: person.dir.clone(),
            agent: "pretend".into(),
            goals: vec![GOAL.into()],
            ideas: vec![PICK.into(), "Show a random hiking joke".into()],
            off_limits_files: vec!["secret/".into()],
            off_limits_sentences: vec!["Never change how notes are stored.".into()],
            note: "Keep it small.".into(),
            ..ProjectSettings::default()
        };
        let models = resolve_models(&pretend_entry(), &rows(), &settings.strengths).unwrap();
        Run {
            home,
            copy,
            person,
            _door: door,
            desk,
            id: tag.to_string(),
            agent,
            settings,
            models,
        }
    }

    fn drive(&self) -> (RunRecord, Reached) {
        self.drive_announcing(None)
    }

    /// `drive`, telling `announce` each step as it begins.
    fn drive_announcing(&self, announce: Option<Announce>) -> (RunRecord, Reached) {
        let mut record =
            RunRecord::start(&self.home, "p", &self.settings, chrono::Utc::now()).unwrap();
        let skills = skills();
        let agent: Arc<dyn StepAgent> = self.agent.clone();
        let mut drive = Drive {
            home: &self.home,
            record: &mut record,
            copy: &self.copy.dir,
            agent,
            skills: &skills,
            models: &self.models,
            desk: Some((&self.desk, self.id.clone())),
            step_limit: Duration::from_secs(60),
            challenge_limit: Duration::from_secs(30),
            outside_seen: None,
            announce,
        };
        let reached = drive.drive().unwrap();
        let back = RunRecord::load(&self.home, "p", record.number)
            .unwrap()
            .unwrap();
        (back, reached)
    }
}
/* ------------------------------------------------------------- tests */

/// How the driver left the run: an ending it asks for, or a failed try,
/// which ends the run as Broke partway once its retries are used up.
fn ended(reached: &Reached) -> (EndKind, String) {
    match reached {
        Reached::Ended(e) => (e.kind, e.reason.clone()),
        Reached::Failed(f) => (EndKind::BrokePartway, f.words()),
        other => panic!("the run did not end: {other:?}"),
    }
}

#[test]
fn a_full_pass_from_idea_to_documented_phases() {
    let r = Run::new("full pass");
    let (record, reached) = r.drive();
    assert_eq!(
        reached,
        Reached::Documented {
            feature: FEATURE.into(),
            phases: 2
        }
    );
    assert_eq!(
        record.done,
        vec![Step::Idea, Step::Pathfinder, Step::Plan, Step::Document]
    );
    assert!(record.ending.is_none());
    assert_eq!(record.idea.as_deref(), Some(PICK));
    assert_eq!(record.goal.as_deref(), Some(GOAL));
    assert_eq!(record.feature.as_deref(), Some(FEATURE));
    assert!(record.marks_checked);
    assert!(record.outside.is_empty(), "{:?}", record.outside);
    assert_eq!(
        r.agent.names(),
        vec![
            "idea",
            "challenge-1-1",
            "pathfinder",
            "plan",
            "marks-check-1",
            "document"
        ]
    );

    // Every working step was told to read the rules first; the challenger
    // and the check started read-only, as helpers, at their strengths.
    let run_dir = record.dir(&r.home);
    let rules = run_dir.join(RULES_FILE);
    let text = std::fs::read_to_string(&rules).unwrap();
    assert!(!text.contains("{{") && !text.contains("}}"));
    assert!(text.contains("| Review, triage and re-check | `large-3` |"));
    for name in ["idea", "pathfinder", "plan", "document"] {
        let job = r.agent.job(name);
        assert!(
            job.prompt.starts_with(&format!(
                "Read the file \"{}\" before anything else",
                rules.to_string_lossy().replace('\\', "/")
            )),
            "{name}: {}",
            job.prompt
        );
        assert!(!job.read_only && !job.helper);
        assert!(job.prompt.contains("The person's note: Keep it small."));
        assert!(job.prompt.contains("- Never change how notes are stored."));
    }
    assert!(r
        .agent
        .job("pathfinder")
        .prompt
        .contains("plan2code-0-pathfinder/SKILL.md"));
    assert!(r
        .agent
        .job("plan")
        .prompt
        .contains("The spec folder: specs/share-notes/"));
    assert!(r.agent.job("idea").prompt.contains(GOAL));
    let challenger = r.agent.job("challenge-1-1");
    assert!(challenger.read_only && challenger.helper);
    assert!(r.agent.job("marks-check-1").read_only);

    // Both sides of the challenge, and the joined answers.
    let challenge = Challenges::of_run(&run_dir).get(1).unwrap();
    assert_eq!(challenge.answer.unwrap().strength, Weight::Some);
    assert_eq!(challenge.decision.unwrap().outcome, Verdict::Kept);
    let joined: Vec<JoinedRow> =
        serde_json::from_str(&std::fs::read_to_string(run_dir.join("answers.json")).unwrap())
            .unwrap();
    // The not challenged row is judged before the challenged one.
    assert_eq!(joined[0].row.question, "How long does a link last?");
    assert_eq!(joined[0].group, Group::NotChallenged);
    let pick = joined
        .iter()
        .find(|j| j.row.question == "Which idea does this run build?")
        .unwrap();
    assert_eq!(pick.group, Group::Marked);
    assert_eq!(pick.challenge.as_ref().map(|c| c.number), Some(1));
    // Every marked choice has both sides of a challenge, or "not challenged".
    for row in joined.iter().filter(|j| !j.mark.is_empty()) {
        assert!(
            row.challenge.as_ref().is_some_and(|c| c.answer.is_some()) || row.not_challenged,
            "{row:?}"
        );
    }
    assert_eq!(record.marks.len(), 2);

    // The saved copy holds the spec, XSI's folder and the answers.
    let saved = run_dir.join("specs");
    for file in [
        "share-notes/overview.md",
        "share-notes/phase-2.md",
        "share-notes/PLAN-DRAFT-20261218.md",
        "share-notes/pathfinder/map.md",
        "_xsi/idea.json",
        "_xsi/idea.md",
        "answers.md",
    ] {
        assert!(saved.join(file).is_file(), "{file} was not saved");
    }
    // The losers were kept, the person's list was not changed.
    let leftovers = load_leftovers(&r.home, "p").unwrap();
    assert_eq!(leftovers.leftovers.len(), 1);
    assert_eq!(leftovers.leftovers[0].idea, "Export notes to CSV");
    assert!(leftovers.person[0].reason.starts_with("serves no goal yet"));
    assert_eq!(record.settings.ideas, r.settings.ideas);
}

#[test]
fn each_step_is_written_to_the_line_the_moment_it_begins() {
    let r = Run::new("announced");
    // A line with this project's run going, as the scheduler leaves it.
    let clock: Arc<dyn Clock> = Arc::new(SystemClock);
    let line = Arc::new(LineBook::open(&r.home, clock).unwrap());
    let app = AppSettings::default();
    let projects: BTreeMap<String, ProjectSettings> = [(
        "p".to_string(),
        ProjectSettings {
            on: true,
            ..r.settings.clone()
        },
    )]
    .into();
    let (usage, waiting) = (BTreeMap::new(), BTreeMap::new());
    let (held, window) = (BTreeSet::new(), BTreeSet::new());
    let world = || LineWorld {
        usage: &usage,
        waiting_runs: &waiting,
        held_projects: &held,
        window_projects: &window,
    };
    let settings = || Settings {
        app: &app,
        projects: &projects,
    };
    line.press_run_now("p", true, settings(), world()).unwrap();
    assert_eq!(line.next(settings(), world()).unwrap().start.len(), 1);
    line.set_step("p", 1, "setup").unwrap();

    // What the agent sees on the line while its step goes, with no
    // scheduler pass in between.
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let step_on_line = {
        let line = Arc::clone(&line);
        move || line.state().running[0].step.clone()
    };
    for (name, write_step) in [
        ("plan", write_plan as fn(&Path)),
        ("document", |f: &Path| write_document(f, 2)),
    ] {
        let (seen, step_on_line) = (Arc::clone(&seen), step_on_line.clone());
        r.agent.on(
            name,
            Arc::new(move |job, _| {
                seen.lock()
                    .unwrap()
                    .push(format!("{} on the line", step_on_line()));
                write_step(&job.folder);
                done()
            }),
        );
    }
    let words = Arc::new(Mutex::new(Vec::<String>::new()));
    let announce: Announce = {
        let (line, words) = (Arc::clone(&line), Arc::clone(&words));
        Arc::new(move |word: &str| {
            line.set_step("p", 1, word).unwrap();
            words.lock().unwrap().push(word.to_string());
        })
    };
    let (record, reached) = r.drive_announcing(Some(announce));
    assert!(matches!(reached, Reached::Documented { .. }), "{reached:?}");
    assert_eq!(record.number, 1);
    assert_eq!(
        *words.lock().unwrap(),
        ["idea", "pathfinder", "plan", "document"]
    );
    assert_eq!(
        *seen.lock().unwrap(),
        ["plan on the line", "document on the line"]
    );
    assert_eq!(line.state().running[0].step, "document");
    assert_eq!(line.state().running[0].run, Some(1));
}

#[test]
fn every_step_leaves_a_saved_copy() {
    let r = Run::new("copies");
    let seen: Arc<Mutex<Vec<(String, bool)>>> = Arc::new(Mutex::new(Vec::new()));
    // Before each later step starts, the copy from the step before is there.
    for (name, file) in [
        ("pathfinder", "_xsi/idea.json"),
        ("plan", "share-notes/pathfinder/map.md"),
        ("document", "share-notes/PLAN-DRAFT-20261218.md"),
    ] {
        let seen = Arc::clone(&seen);
        let home = r.home.clone();
        let agent = Arc::downgrade(&r.agent);
        r.agent.on(
            name,
            Arc::new(move |job, _| {
                let saved = home.join("projects/p/runs/1/specs").join(file).is_file();
                seen.lock().unwrap().push((job.name.clone(), saved));
                agent.upgrade().unwrap().usual(job)
            }),
        );
    }
    let (_, reached) = r.drive();
    assert!(matches!(reached, Reached::Documented { .. }));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 3);
    assert!(seen.iter().all(|(_, saved)| *saved), "{seen:?}");
}

#[test]
fn no_idea_passes_and_the_run_ends_with_the_reason() {
    let r = Run::new("nothing");
    r.agent.on(
        "idea",
        Arc::new(|job, _| {
            write_idea(&job.folder, None, None);
            // A pick-less file that still leaves the good idea passing is
            // not "nothing": make every idea fail.
            let path = job.folder.join(idea::IDEA_JSON);
            let mut file: IdeaFile =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            for i in &mut file.ideas {
                i.tests.serves_goal = Some(idea::Test {
                    pass: false,
                    why: "no goal".into(),
                });
            }
            std::fs::write(&path, serde_json::to_string(&file).unwrap()).unwrap();
            done()
        }),
    );
    let (record, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::NothingWorthDoing);
    assert_eq!(reason, "No idea serves a goal and can be checked.");
    assert_eq!(record.done, vec![Step::Idea]);
    assert_eq!(r.agent.names(), vec!["idea"]);
    // A saved copy even for a run that ends at its first step.
    assert!(record.dir(&r.home).join("specs/_xsi/idea.json").is_file());
}

#[test]
fn a_pick_that_serves_no_goal_or_touches_off_limits_fails_the_check() {
    for (tag, goal, files, words) in [
        (
            "no goal",
            "A goal nobody wrote",
            vec!["src/share.js"],
            "not one of the project's goals",
        ),
        (
            "off limits",
            GOAL,
            vec!["secret/keys.js"],
            "secret/keys.js, which is off-limits",
        ),
        (
            "holds off limits",
            GOAL,
            vec!["secret"],
            "secret, which is off-limits",
        ),
    ] {
        let r = Run::new(&format!("pick {tag}"));
        let files: Vec<&'static str> = files.clone();
        r.agent.on(
            "idea",
            Arc::new(move |job, world| {
                let (n, _) = world.challenge(&job.folder, "Which idea?", "kept");
                write_idea(&job.folder, Some((goal, &files)), Some(n));
                done()
            }),
        );
        let (record, reached) = r.drive();
        let (kind, reason) = ended(&reached);
        assert_eq!(kind, EndKind::BrokePartway, "{tag}");
        assert!(reason.contains(words), "{tag}: {reason}");
        assert!(record.done.is_empty());
    }
}

#[test]
fn a_pick_from_the_persons_list_keeps_its_words() {
    let r = Run::new("pick reworded");
    r.agent.on(
        "idea",
        Arc::new(|job, world| {
            let (n, _) = world.challenge(&job.folder, "Which idea?", "kept");
            write_idea(&job.folder, Some((GOAL, &["src/share.js"])), Some(n));
            let file = job.folder.join(idea::IDEA_JSON);
            let text = std::fs::read_to_string(&file).unwrap();
            // Said another way, it could not be taken off the list.
            std::fs::write(&file, text.replace(PICK, "Share notes with a link")).unwrap();
            done()
        }),
    );
    let (_, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(reason.contains("word for word"), "{reason}");
}

#[test]
fn done_with_a_missing_or_broken_file_is_not_done() {
    // A broken idea file.
    let r = Run::new("broken idea");
    r.agent.on(
        "idea",
        Arc::new(|job, _| {
            write(&job.folder, idea::IDEA_JSON, "{ not json");
            done()
        }),
    );
    let (_, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(
        reason.contains("did not pass the check") && reason.contains("does not read"),
        "{reason}"
    );

    // A Pathfinder that left no plan draft.
    let r = Run::new("no draft");
    r.agent.on(
        "pathfinder",
        Arc::new(|job, _| {
            write_pathfinder(&job.folder, FEATURE);
            std::fs::remove_file(
                job.folder
                    .join(format!("specs/{FEATURE}/PLAN-DRAFT-20261218.md")),
            )
            .unwrap();
            done()
        }),
    );
    let (record, reached) = r.drive();
    let (_, reason) = ended(&reached);
    assert!(reason.contains("no plan draft"), "{reason}");
    assert_eq!(record.done, vec![Step::Idea]);
    assert_eq!(record.step, Some(Step::Pathfinder));
    // The driver never ends a run itself.
    assert!(record.ending.is_none());

    // A plan draft that is not Complete.
    let r = Run::new("draft not complete");
    r.agent.on("plan", Arc::new(|_, _| done()));
    let (_, reached) = r.drive();
    assert!(ended(&reached).1.contains("not Complete"), "{reached:?}");

    // A Document that wrote a broken phase file.
    let r = Run::new("broken phase");
    r.agent.on(
        "document",
        Arc::new(|job, _| {
            write_document(&job.folder, 2);
            write(
                &job.folder,
                &format!("specs/{FEATURE}/phase-2.md"),
                "# Phase 2\n\n## Tasks\n\n- [ ] not a task line\n",
            );
            done()
        }),
    );
    let (_, reached) = r.drive();
    assert!(
        ended(&reached).1.contains("specs.mjs check did not pass"),
        "{reached:?}"
    );

    // An agent that did not say done.
    let r = Run::new("crashed");
    r.agent.on(
        "plan",
        Arc::new(|job, _| {
            write_plan(&job.folder);
            StepEnd::of(Outcome::Crashed(
                "The agent exited without saying it was done.".into(),
            ))
        }),
    );
    let (record, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(
        reason.starts_with("The plan step did not finish"),
        "{reason}"
    );
    assert_eq!(
        record.steps.last().unwrap().outcome,
        "The agent exited without saying it was done."
    );
}

#[test]
fn challenges_kept_changed_failed_once_and_failed_twice() {
    let r = Run::new("challenges");
    let tries = Arc::new(Mutex::new(0u32));
    // Challenge 2 fails once, challenge 3 twice.
    for (name, answer) in [
        (
            "challenge-1-1",
            Some("STRENGTH: strong ARGUMENT: Export reaches more. BETTER: Export notes to CSV"),
        ),
        ("challenge-2-1", None),
        (
            "challenge-2-2",
            Some("STRENGTH: none ARGUMENT: The pick is right. BETTER: none"),
        ),
        ("challenge-3-1", None),
        ("challenge-3-2", None),
    ] {
        let tries = Arc::clone(&tries);
        r.agent.on(
            name,
            Arc::new(move |_, _| {
                *tries.lock().unwrap() += 1;
                match answer {
                    Some(text) => said(text),
                    None => StepEnd::of(Outcome::Silent),
                }
            }),
        );
    }
    let outcomes: Arc<Mutex<Vec<(u32, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let o = Arc::clone(&outcomes);
    r.agent.on(
        "idea",
        Arc::new(move |job, world| {
            let mut o = o.lock().unwrap();
            o.push(world.challenge(&job.folder, "First choice?", "kept"));
            o.push(world.challenge(&job.folder, "Second choice?", "changed"));
            o.push(world.challenge(&job.folder, "Third choice?", "kept"));
            // Asking the first again gives the same number and no new start.
            write(
                &job.folder,
                "specs/_xsi/again.json",
                &json!({"step":"idea","question":"first choice?","options":["a"],"pick":"a","reasons":"r","mark":"a guess"}).to_string(),
            );
            let (code, line) = world.xsi(&job.folder, &["ask", "specs/_xsi/again.json"]);
            assert_eq!(code, 0, "{line}");
            o.push((line.split_whitespace().nth(1).unwrap().parse().unwrap(), line));
            // A second decision is refused.
            let (code, line) = world.xsi(&job.folder, &["decide", "1", "changed", "x", "y"]);
            assert_eq!(code, 2, "{line}");
            assert!(line.contains("already decided"), "{line}");
            write(
                &job.folder,
                "specs/_xsi/ANSWERS.md",
                "## Choices\n\n| Step | Question | Answer | Why | Check this |\n|---|---|---|---|---|\n| idea | First choice? | a | r | a guess, challenge 1 |\n| idea | Second choice? | b | r | hard to undo, challenge 2 |\n| idea | Third choice? | c | r | a guess, not challenged |\n",
            );
            write_idea(&job.folder, Some((GOAL, &["src/share.js"])), Some(1));
            done()
        }),
    );
    let (record, reached) = r.drive();
    assert!(matches!(reached, Reached::Documented { .. }), "{reached:?}");
    let outcomes = outcomes.lock().unwrap();
    assert_eq!(
        outcomes.iter().map(|(n, _)| *n).collect::<Vec<_>>(),
        vec![1, 2, 3, 1]
    );
    assert!(
        outcomes[0].1.starts_with("Challenge 1 (strong)"),
        "{}",
        outcomes[0].1
    );
    assert!(
        outcomes[2].1.contains("not challenged"),
        "{}",
        outcomes[2].1
    );
    assert_eq!(*tries.lock().unwrap(), 5);
    let all = Challenges::of_run(&record.dir(&r.home)).all();
    assert_eq!(all[&1].decision.as_ref().unwrap().outcome, Verdict::Kept);
    assert_eq!(all[&2].decision.as_ref().unwrap().outcome, Verdict::Changed);
    assert_eq!(all[&2].tries, 2);
    assert!(all[&3].not_challenged && all[&3].decision.is_none());
    // The kept strong challenge is judged first, the not challenged next.
    let joined: Vec<JoinedRow> = serde_json::from_str(
        &std::fs::read_to_string(record.dir(&r.home).join("answers.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(joined[0].group, Group::OverruledStrong);
    assert_eq!(joined[0].row.question, "First choice?");
    assert!(joined
        .iter()
        .any(|j| j.row.question == "Third choice?" && j.group == Group::NotChallenged));
}

#[test]
fn a_missed_mark_is_found_challenged_and_settled_before_document() {
    let r = Run::new("missed mark");
    // The check names "What is the command called?", the second unmarked row.
    r.agent.on(
        "marks-check-1",
        Arc::new(|job, _| {
            assert!(job.prompt.contains("What is the command called?"));
            assert!(
                !job.prompt.contains("How long does a link last?"),
                "a marked row was offered"
            );
            let n = job
                .prompt
                .lines()
                .find(|l| l.contains("What is the command called?"))
                .and_then(|l| l.split('.').next())
                .unwrap()
                .to_string();
            said(&format!("MARK {n}: changes what people see or do"))
        }),
    );
    r.agent.on(
        "marks",
        Arc::new(|job, world| {
            assert!(job.prompt.contains("What is the command called?"));
            assert!(job.prompt.contains("Challenge 2"), "{}", job.prompt);
            let (code, line) = world.xsi(
                &job.folder,
                &["decide", "2", "changed", "notes share", "clearer"],
            );
            assert_eq!(code, 0, "{line}");
            done()
        }),
    );
    let (record, reached) = r.drive();
    assert!(matches!(reached, Reached::Documented { .. }), "{reached:?}");
    assert_eq!(
        record.done,
        vec![
            Step::Idea,
            Step::Pathfinder,
            Step::Plan,
            Step::Marks,
            Step::Document
        ]
    );
    assert_eq!(
        record
            .added_marks
            .get("What is the command called?")
            .map(String::as_str),
        Some("changes what people see or do")
    );
    let mark = record
        .marks
        .iter()
        .find(|m| m.question == "What is the command called?")
        .unwrap();
    assert_eq!(mark.challenge, Some(2));
    let names = r.agent.names();
    let check = names.iter().position(|n| n == "marks-check-1").unwrap();
    let document = names.iter().position(|n| n == "document").unwrap();
    assert!(check < document);
    assert_eq!(
        names
            .iter()
            .filter(|n| n.starts_with("marks-check"))
            .count(),
        1
    );
}

#[test]
fn a_mark_check_that_fails_twice_is_noted_and_the_run_goes_on() {
    let r = Run::new("marks fail");
    for name in ["marks-check-1", "marks-check-2"] {
        r.agent.on(name, Arc::new(|_, _| said("I could not tell.")));
    }
    let (record, reached) = r.drive();
    assert!(matches!(reached, Reached::Documented { .. }), "{reached:?}");
    assert!(record.marks_checked);
    assert!(record.marks_check_failed, "the judging page says so");
    assert!(record.added_marks.is_empty());
    assert!(
        record
            .notes
            .iter()
            .any(|n| n.contains("not checked for missed marks")),
        "{:?}",
        record.notes
    );
}

#[test]
fn a_plan_of_eleven_phases_is_cut_once() {
    let r = Run::new("cut once");
    r.agent.on(
        "document",
        Arc::new(|job, _| {
            write_document(&job.folder, 11);
            done()
        }),
    );
    r.agent.on(
        "cut",
        Arc::new(|job, _| {
            assert!(
                job.prompt.contains("came out at 11 phases"),
                "{}",
                job.prompt
            );
            write_plan(&job.folder);
            write(
                &job.folder,
                "specs/_xsi/cut.json",
                r#"{"piece":true,"rest":"Share with whole groups"}"#,
            );
            done()
        }),
    );
    r.agent.on(
        "document-2",
        Arc::new(|job, _| {
            assert!(!job
                .folder
                .join(format!("specs/{FEATURE}/phase-11.md"))
                .exists());
            write_document(&job.folder, 3);
            done()
        }),
    );
    let (record, reached) = r.drive();
    assert_eq!(
        reached,
        Reached::Documented {
            feature: FEATURE.into(),
            phases: 3
        }
    );
    assert!(record.cut);
    assert_eq!(record.tries_of(Step::Document), 2);
    let leftovers = load_leftovers(&r.home, "p").unwrap();
    let rest = leftovers
        .leftovers
        .iter()
        .find(|l| l.idea == "Share with whole groups")
        .unwrap();
    assert_eq!(rest.cut_from.as_deref(), Some(PICK));
    assert_eq!(rest.goal, GOAL);
}

#[test]
fn a_plan_that_cannot_be_cut_or_stays_too_long_is_too_big() {
    let r = Run::new("no piece");
    r.agent.on(
        "document",
        Arc::new(|job, _| {
            write_document(&job.folder, 11);
            done()
        }),
    );
    r.agent.on(
        "cut",
        Arc::new(|job, _| {
            write(
                &job.folder,
                "specs/_xsi/cut.json",
                r#"{"piece":false,"reason":"Every part needs the others."}"#,
            );
            done()
        }),
    );
    let (record, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::TooBig);
    assert!(reason.contains("Every part needs the others."), "{reason}");
    assert!(record.cut);

    let r = Run::new("still long");
    for name in ["document", "document-2"] {
        r.agent.on(
            name,
            Arc::new(|job, _| {
                write_document(&job.folder, 11);
                done()
            }),
        );
    }
    r.agent.on(
        "cut",
        Arc::new(|job, _| {
            write_plan(&job.folder);
            write(
                &job.folder,
                "specs/_xsi/cut.json",
                r#"{"piece":true,"rest":"The rest"}"#,
            );
            done()
        }),
    );
    let (_, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::TooBig);
    assert!(reason.contains("After one cut"), "{reason}");
    assert_eq!(r.agent.names().iter().filter(|n| *n == "cut").count(), 1);
}

#[test]
fn an_agent_that_commits_is_moved_back_and_keeps_its_files() {
    let r = Run::new("commits");
    let start = git(&r.copy.dir, &["rev-parse", "HEAD"]);
    r.agent.on(
        "plan",
        Arc::new(|job, _| {
            write_plan(&job.folder);
            git(&job.folder, &["add", "-A"]);
            git(
                &job.folder,
                &["commit", "-q", "-m", "the agent's own commit"],
            );
            done()
        }),
    );
    let (record, reached) = r.drive();
    assert!(matches!(reached, Reached::Documented { .. }), "{reached:?}");
    assert_eq!(git(&r.copy.dir, &["rev-parse", "HEAD"]), start);
    assert!(r
        .copy
        .dir
        .join(format!("specs/{FEATURE}/PLAN-DRAFT-20261218.md"))
        .is_file());
    assert!(
        record
            .notes
            .iter()
            .any(|n| n.contains("made a commit in the plan step")),
        "{:?}",
        record.notes
    );
}

#[test]
fn two_new_spec_folders_fail_the_step() {
    let r = Run::new("two folders");
    r.agent.on(
        "pathfinder",
        Arc::new(|job, _| {
            write_pathfinder(&job.folder, FEATURE);
            write(&job.folder, "specs/another/notes.md", "x");
            done()
        }),
    );
    let (_, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(reason.contains("2 new spec folders"), "{reason}");

    // A folder that appears later is refused too.
    let r = Run::new("later folder");
    r.agent.on(
        "plan",
        Arc::new(|job, _| {
            write_plan(&job.folder);
            write(&job.folder, "specs/extra/notes.md", "x");
            done()
        }),
    );
    let (_, reached) = r.drive();
    assert!(
        ended(&reached).1.contains("further spec folder"),
        "{reached:?}"
    );
}

#[test]
fn a_branch_approve_made_meanwhile_is_no_surprise() {
    use plan2code_xsi_lib::rebuild::{load_runs, save_run};
    let r = Run::new("outside approve");
    let earlier = RunRecord::start(&r.home, "p", &r.settings, chrono::Utc::now()).unwrap();
    let person = r.person.dir.clone();
    let home = r.home.clone();
    r.agent.on(
        "plan",
        Arc::new(move |job, _| {
            write_plan(&job.folder);
            // Approve makes its branch, and an agent one that looks like it.
            git(&person, &["branch", "xsi-1-sort"]);
            git(&person, &["branch", "xsi-2-other"]);
            let mut runs = load_runs(&home, "p").unwrap();
            let run = runs.get_mut(&earlier.number).unwrap();
            run.stack.approved_branches.push("xsi-1-sort".into());
            save_run(&home, "p", earlier.number, run).unwrap();
            done()
        }),
    );
    let (record, _) = r.drive();
    let listed = record.outside.join("\n");
    assert!(
        listed.contains("the branch xsi-2-other was made"),
        "{listed}"
    );
    assert!(!listed.contains("xsi-1-sort"), "{listed}");
}

#[test]
fn a_change_in_the_persons_folder_is_listed_and_left_alone() {
    let r = Run::new("outside");
    let person = r.person.dir.clone();
    r.agent.on(
        "plan",
        Arc::new(move |job, _| {
            write_plan(&job.folder);
            std::fs::write(person.join("README.md"), "changed by someone\n").unwrap();
            done()
        }),
    );
    let (record, _) = r.drive();
    assert!(
        record
            .outside
            .iter()
            .any(|l| l.contains("During the plan step: README.md changed. Was that you?")),
        "{:?}",
        record.outside
    );
    // Listed once, under the step it happened in.
    assert_eq!(
        record
            .outside
            .iter()
            .filter(|l| l.contains("README.md"))
            .count(),
        1,
        "{:?}",
        record.outside
    );
    assert_eq!(
        std::fs::read_to_string(r.person.dir.join("README.md")).unwrap(),
        "changed by someone\n"
    );
}

#[test]
fn an_idea_that_was_rejected_cannot_be_picked() {
    const ENDED: &str = "Export notes to CSV";
    let r = Run::new("ended pick");
    let mut leftovers = idea::Leftovers::default();
    leftovers.end_idea(idea::EndedIdea {
        idea: ENDED.into(),
        why: idea::EndedWhy::RejectedWrongIdea,
        reason: String::new(),
        run: 1,
        goals: vec![GOAL.into()],
        project_commit: String::new(),
    });
    idea::save_leftovers(&r.home, "p", &leftovers).unwrap();
    r.agent.on(
        "idea",
        Arc::new(|job, world| {
            let (n, _) = world.challenge(&job.folder, "Which idea?", "kept");
            write_idea(&job.folder, Some((GOAL, &["src/share.js"])), Some(n));
            let file = job.folder.join(idea::IDEA_JSON);
            let mut said: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            said["pick"] = json!(ENDED);
            std::fs::write(&file, said.to_string()).unwrap();
            done()
        }),
    );
    let (_, reached) = r.drive();
    let (kind, reason) = ended(&reached);
    assert_eq!(kind, EndKind::BrokePartway);
    assert!(reason.contains("must not be picked"), "{reason}");
    assert!(reason.contains("wrong idea in run 1"), "{reason}");
}

#[test]
fn a_leftover_deleted_during_the_idea_step_stays_deleted() {
    let r = Run::new("press meanwhile");
    let mut leftovers = idea::Leftovers::default();
    leftovers.keep_cut_rest("Old rest", GOAL, "Old idea", 1);
    idea::save_leftovers(&r.home, "p", &leftovers).unwrap();
    let home = r.home.clone();
    let agent = Arc::downgrade(&r.agent);
    r.agent.on(
        "idea",
        Arc::new(move |job, _| {
            // The person presses Delete while the step runs.
            assert!(idea::delete(&home, "p", "Old rest").unwrap());
            agent.upgrade().unwrap().usual(job)
        }),
    );
    let (_, reached) = r.drive();
    assert!(matches!(reached, Reached::Documented { .. }), "{reached:?}");
    let after = load_leftovers(&r.home, "p").unwrap();
    assert!(
        after.leftovers.iter().all(|l| l.idea != "Old rest"),
        "{:?}",
        after.leftovers
    );
    assert!(after
        .leftovers
        .iter()
        .any(|l| l.idea == "Export notes to CSV"));
}

#[test]
fn the_picks_challenge_must_be_about_the_pick_and_decided() {
    // A challenge of another question.
    let r = Run::new("other challenge");
    r.agent.on(
        "idea",
        Arc::new(|job, world| {
            write(
                &job.folder,
                "specs/_xsi/other.json",
                &json!({"step":"plan","question":"Which color?","options":["red","blue"],"pick":"red","reasons":"r","mark":"a guess"}).to_string(),
            );
            let (code, said) = world.xsi(&job.folder, &["ask", "specs/_xsi/other.json"]);
            assert_eq!(code, 0, "{said}");
            let (code, _) = world.xsi(&job.folder, &["decide", "1", "kept", "red", "fine"]);
            assert_eq!(code, 0);
            write_idea(&job.folder, Some((GOAL, &["src/share.js"])), Some(1));
            done()
        }),
    );
    let (_, reached) = r.drive();
    assert!(
        ended(&reached).1.contains("is not about the pick"),
        "{reached:?}"
    );

    // The pick's challenge, answered but never decided.
    let r = Run::new("undecided");
    r.agent.on(
        "idea",
        Arc::new(|job, world| {
            write(
                &job.folder,
                "specs/_xsi/pick.json",
                &json!({"step":"idea","question":"Which idea?","options":[PICK,"Export"],"pick":PICK,"reasons":"r","mark":"changes what people see or do"}).to_string(),
            );
            let (code, said) = world.xsi(&job.folder, &["ask", "specs/_xsi/pick.json"]);
            assert_eq!(code, 0, "{said}");
            write_idea(&job.folder, Some((GOAL, &["src/share.js"])), Some(1));
            done()
        }),
    );
    let (_, reached) = r.drive();
    assert!(ended(&reached).1.contains("never decided"), "{reached:?}");
}

#[test]
fn a_phase_limit_from_the_project_is_used() {
    let mut r = Run::new("limit");
    r.settings.limits = Limits {
        phases: 1,
        ..Limits::default()
    };
    r.agent.on(
        "cut",
        Arc::new(|job, _| {
            assert!(job.prompt.contains("limit is 1"), "{}", job.prompt);
            write(
                &job.folder,
                "specs/_xsi/cut.json",
                r#"{"piece":false,"reason":"no"}"#,
            );
            done()
        }),
    );
    let (_, reached) = r.drive();
    assert_eq!(ended(&reached).0, EndKind::TooBig);
}

/* ---------------------------------- the real runner, with the fake agent */

fn fake_agent_path() -> PathBuf {
    static BUILD: std::sync::Once = std::sync::Once::new();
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

fn wait_text(job: &RunningJob, text: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !job.screen().spaced_tail().contains(text) {
        assert!(Instant::now() < deadline, "never saw {text:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn the_runner_answers_through_a_helpers_own_door_entry() {
    let home = folder("runner home");
    let repo = Repo::new("runner copy");
    let door = Door::start().unwrap();
    let keys = door.open_run("run-9");
    let ctx = RunContext {
        door: Arc::clone(&door),
        run: "run-9".into(),
        keys,
        tool: install_tool(&home).unwrap(),
    };
    let (own, tool) = (ctx.keys.clone(), ctx.tool.clone());
    let helpers: Arc<Mutex<Vec<String>>> = Arc::default();
    let mut steps = RunnerSteps::new(fake_agent(), ctx, home.join("run"));
    steps.part = Some(Unattended::default());
    steps.rows = Some(rows());
    steps.timing = Timing {
        remind_after: Duration::from_secs(60),
        silent_after: Duration::from_secs(60),
        poll: Duration::from_millis(50),
    };
    let live = repo.dir.clone();
    let keys = Arc::clone(&helpers);
    steps.after_start = Some(Arc::new(move |running: &RunningJob, job: &StepJob| {
        wait_text(running, "FAKE-AGENT ready");
        running.input(b"ENV XSI_KEY\r");
        wait_text(running, "ENV XSI_KEY=");
        let key = || {
            let seen = running.screen().spaced_tail();
            let rest = seen.split("ENV XSI_KEY=").nth(1)?.to_string();
            rest.split_whitespace().next().map(str::to_string)
        };
        keys.lock().unwrap().push(key().expect("the helper's key"));
        if job.name.starts_with("challenge") {
            // The step that asked goes on writing in the copy meanwhile.
            assert_ne!(job.folder, live, "the challenger ran in the copy itself");
            std::fs::write(live.join("written-meanwhile.txt"), "kept").unwrap();
        }
        let line = if job.name.starts_with("challenge") {
            "SIGNAL done STRENGTH: some ARGUMENT: The other fits the code. BETTER: the other"
        } else {
            "SIGNAL done SUGGEST: Make sharing easy WHY: the README asks for it"
        };
        running.input(format!("{line}\r").as_bytes());
    }));
    let steps: Arc<dyn StepAgent> = Arc::new(steps);

    // The challenger: read-only, through XSI's real runner and door.
    let run_dir = home.join("run");
    let reply = answers::ask(
        &answers::AskPlace {
            run_dir: run_dir.clone(),
            folder: repo.dir.clone(),
            agent: Arc::clone(&steps),
            strength: plan2code_app_lib::loop_driver::Strength::Best,
            try_limit: Duration::from_secs(60),
        },
        answers::ChallengeRequest {
            step: "plan".into(),
            question: "Which one?".into(),
            options: vec!["this".into(), "the other".into()],
            pick: "this".into(),
            reasons: "simpler".into(),
            mark: "a guess".into(),
        },
    )
    .unwrap();
    let answer = reply.answer.expect("the challenger answered");
    assert_eq!(answer.strength, Weight::Some);
    assert_eq!(answer.argument, "The other fits the code.");
    assert!(run_dir.join("screens/challenge-1-1.raw").is_file());
    // The challenger's guard put back nothing in the copy itself.
    assert_eq!(
        std::fs::read_to_string(repo.dir.join("written-meanwhile.txt")).unwrap(),
        "kept"
    );

    // Suggestions: none saved, nothing but the answer.
    let project = ProjectSettings {
        goals: vec!["Share notes".into()],
        ..ProjectSettings::default()
    };
    let found = idea::suggest(
        idea::Suggest::Goals,
        &project,
        &[],
        "",
        steps.as_ref(),
        &repo.dir,
    )
    .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].text, "Make sharing easy");
    assert!(!home.join("projects").exists());
    // The helpers' door entries were closed again; the run's own still works.
    let helpers = helpers.lock().unwrap().clone();
    assert!(helpers.len() >= 2, "{helpers:?}");
    for key in &helpers {
        assert_ne!(key, &own.agent, "a helper had the run's own key");
        let (code, words) = node(
            &tool,
            &["done", "late"],
            &repo.dir,
            &[("XSI_DOOR", door.url().as_str()), ("XSI_KEY", key)],
        );
        assert_ne!(code, 0, "a closed key was taken: {words}");
        assert!(!words.starts_with("Use:"), "{words}");
    }
    assert!(door.take_signal("run-9").is_none());
    let (code, words) = node(
        &tool,
        &["done", "mine"],
        &repo.dir,
        &[("XSI_DOOR", door.url().as_str()), ("XSI_KEY", &own.agent)],
    );
    assert_eq!(code, 0, "{words}");
    assert!(door.take_signal("run-9").is_some());
}

#[test]
fn the_rules_name_no_agent_and_no_model_of_their_own() {
    let lower = plan2code_xsi_lib::run::prompts::RULES.to_lowercase();
    for name in [
        "claude", "codex", "devin", "opus", "sonnet", "gpt", "gemini",
    ] {
        assert!(!lower.contains(name), "the rules name {name}");
    }
    let models = resolve_models(
        &pretend_entry(),
        &rows(),
        &ProjectSettings::default().strengths,
    )
    .unwrap();
    let text =
        plan2code_xsi_lib::run::prompts::fill_rules(Path::new("/x/xsi.mjs"), &models).unwrap();
    assert!(!text.contains("{{"));
    assert!(!text.to_lowercase().contains("pretend agent"));
}

/* ------------------------------------------------------ the suggestions */

/// A pretend agent that ends the suggestion helper as told.
struct Saying {
    end: Outcome,
    said: Option<String>,
    halted: bool,
    prompts: Mutex<Vec<String>>,
}

impl Saying {
    fn done(said: &str) -> Saying {
        Saying {
            end: Outcome::Done,
            said: Some(said.into()),
            halted: false,
            prompts: Mutex::default(),
        }
    }
}

impl StepAgent for Saying {
    fn tool(&self) -> PathBuf {
        PathBuf::from("/x/xsi.mjs")
    }

    fn halted(&self) -> bool {
        self.halted
    }

    fn run(&self, job: &StepJob) -> StepEnd {
        self.prompts.lock().unwrap().push(job.prompt.clone());
        assert!(job.read_only && job.helper);
        StepEnd {
            outcome: self.end.clone(),
            said: self.said.clone(),
            usage: None,
            last_words: None,
        }
    }
}

fn answer_of(count: usize) -> String {
    let kinds = ["Features", "Fixes", "Speed", "Tests", "Looks"];
    (1..=count)
        .map(|n| {
            format!(
                "SUGGEST: Suggestion {n} KIND: {} WHY: because {n}. ",
                kinds[n % kinds.len()]
            )
        })
        .collect()
}

#[test]
fn ten_suggestions_come_back_with_kinds_and_fewer_come_back_as_they_are() {
    let project = ProjectSettings::default();
    let folder = Path::new(".");
    let ten = Saying::done(&answer_of(12));
    let found = idea::suggest(idea::Suggest::Ideas, &project, &[], "", &ten, folder).unwrap();
    assert_eq!(found.len(), 10);
    assert!(found
        .iter()
        .all(|s| !s.kind.is_empty() && !s.why.is_empty()));
    let prompt = ten.prompts.lock().unwrap()[0].clone();
    assert!(prompt.contains("suggest 10 ideas"), "{prompt}");

    let seven = Saying::done(&answer_of(7));
    let found = idea::suggest(idea::Suggest::Goals, &project, &[], "", &seven, folder).unwrap();
    assert_eq!(found.len(), 7);
}

#[test]
fn a_hint_reaches_the_agent() {
    let project = ProjectSettings::default();
    let said = Saying::done(&answer_of(2));
    let folder = Path::new(".");
    idea::suggest(idea::Suggest::Goals, &project, &[], "speed", &said, folder).unwrap();
    let prompt = said.prompts.lock().unwrap()[0].clone();
    assert!(prompt.contains("\"speed\""), "{prompt}");
}

#[test]
fn an_answer_with_no_suggestion_in_it_is_an_error() {
    let project = ProjectSettings::default();
    let said = Saying::done("I found nothing to suggest.");
    let error = idea::suggest(
        idea::Suggest::Goals,
        &project,
        &[],
        "",
        &said,
        Path::new("."),
    )
    .unwrap_err();
    assert_eq!(error, "The suggestions could not be read.");
}

#[test]
fn a_helper_that_is_stopped_returns_canceled() {
    let project = ProjectSettings::default();
    let stopped = Saying {
        end: Outcome::Stopped,
        said: None,
        halted: true,
        prompts: Mutex::default(),
    };
    let error = idea::suggest(
        idea::Suggest::Goals,
        &project,
        &[],
        "",
        &stopped,
        Path::new("."),
    )
    .unwrap_err();
    assert_eq!(error, "Canceled");
    // A time-out is not a cancel.
    let late = Saying {
        halted: false,
        ..Saying {
            end: Outcome::Stopped,
            said: None,
            halted: false,
            prompts: Mutex::default(),
        }
    };
    let error = idea::suggest(
        idea::Suggest::Goals,
        &project,
        &[],
        "",
        &late,
        Path::new("."),
    )
    .unwrap_err();
    assert!(error.starts_with("No suggestions came back"), "{error}");
}

#[test]
fn a_second_ask_sends_what_was_shown_and_gets_none_of_it_again() {
    let project = ProjectSettings::default();
    let folder = Path::new(".");
    let first = Saying::done(&answer_of(6));
    let shown = idea::suggest(idea::Suggest::Goals, &project, &[], "", &first, folder).unwrap();
    assert_eq!(shown.len(), 6);

    // The agent repeats three of them and adds two.
    let second = Saying::done(&format!(
        "{}SUGGEST: Brand new KIND: Docs WHY: x SUGGEST: Another KIND: Safety WHY: y",
        answer_of(3)
    ));
    let more = idea::suggest(idea::Suggest::Goals, &project, &shown, "", &second, folder).unwrap();
    let texts: Vec<&str> = more.iter().map(|s| s.text.as_str()).collect();
    assert_eq!(texts, vec!["Brand new", "Another"]);
    let prompt = second.prompts.lock().unwrap()[0].clone();
    assert!(
        prompt.contains(
            "- Suggestion 1
"
        ),
        "{prompt}"
    );
    assert!(
        prompt.contains("Kinds already shown, prefer the others:"),
        "{prompt}"
    );
}
