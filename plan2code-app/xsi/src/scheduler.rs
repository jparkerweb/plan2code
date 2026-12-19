//! The loop that ties XSI together (Phase 9). Once a minute and after every
//! event it reads the clock, lets the line decide which run may start, and
//! starts each on a thread of its own: the branch rebuilt with its repairs,
//! the copy cleaned and set up, then the steps from the idea to the run's
//! last commit. A step that fails is tried again as `run::retry` says; a run
//! cut off by a crash, sleep, a usage limit or a Stop carries on from its
//! last finished step or phase; and every run ends through `run::ending`.
//!
//! The window does not use the command line way in (`add_project_file` and
//! one run with no window); it is there for trials and tests.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use chrono::{DateTime, Duration as Span, Utc};
use plan2code_app_lib::agents::{find_agent, Agent};
use plan2code_app_lib::loop_driver::{strength_rows_for, Strength};

use crate::agent_runner::{self, Outcome, RunContext};
use crate::checks::{checks_on_main, CheckResult};
use crate::clock::Clock;
use crate::door::{install_tool, Door};
use crate::git;
use crate::guard::{self, CheckJob, CheckJobs};
use crate::line::{self, Kind, LineBook, Pressed, World};
use crate::main_branch::newest_main;
use crate::outside::{self, GotOut, GOT_OUT_FIRST};
use crate::project_check::BRANCH;
use crate::project_copy::{clean, make_copy, run_setup, CopyOf};
use crate::rebuild::{self, keep_commits, Builder};
use crate::repair::{RepairAgent, RunnerAgent, REPAIR_LIMIT};
use crate::run::answers::Desk;
use crate::run::ending::{self, EndKind, EndPlace, StopAnswer};
use crate::run::loop_host::{BuildOptions, BuildResult, BuildRun};
use crate::run::prompts::{fill_rules, resolve_models, write_rules, Models};
use crate::run::record::{Ending, RetryNote, RunRecord};
use crate::run::retry::{
    next_try, put_aside, Next, Tried, WorkClock, AFTER_LIMIT_MINUTES, LIMIT_CHECK_HOURS,
    MOST_WAITING_HOURS,
};
use crate::run::steps::{Drive, Failure, Reached, RunnerSteps, StepAgent, STEP_LIMIT};
use crate::run::{Skills, Step};
use crate::settings::{
    load_app, load_projects, project_name, save_project, ProjectSettings, Strengths,
};

/// How often the scheduler looks when nothing happens.
pub const LOOK_EVERY: Duration = Duration::from_secs(60);
/// How long the small check of an agent at its limit may take.
pub const PROBE_LIMIT: Duration = Duration::from_secs(3 * 60);

/* ------------------------------------------------------------- stopping */

/// Why a run was asked to stop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HaltWhy {
    /// The person pressed Stop.
    Stop,
    /// The run's time limit ran out.
    TimeUp,
    /// Something of the run is already on a server.
    GotOut(String),
}

/// A run's stop switch: the agent going sees the flag; the first reason
/// given is the one kept.
#[derive(Default)]
pub struct Halt {
    flag: Arc<AtomicBool>,
    why: Mutex<Option<HaltWhy>>,
}

impl Halt {
    pub fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }

    pub fn set(&self, why: HaltWhy) {
        let mut held = self.why.lock().unwrap_or_else(|p| p.into_inner());
        if held.is_none() {
            *held = Some(why);
        }
        self.flag.store(true, Ordering::SeqCst);
    }

    pub fn why(&self) -> Option<HaltWhy> {
        self.why.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

/* ------------------------------------------------------------ the agents */

/// How a run starts its agents. XSI's own is [`RealAgents`]; tests give
/// pretend ones.
pub trait Agents: Send + Sync {
    /// The project's agent, by its id in the agent list.
    fn agent(&self, id: &str) -> Option<Agent> {
        find_agent(id)
    }

    /// The model of every step and helper, from the project's strengths.
    fn models(&self, agent: &Agent, strengths: &Strengths) -> Result<Models, String> {
        resolve_models(agent, &strength_rows_for(agent), strengths)
    }

    /// The agent for the steps from the idea to Finalize.
    fn steps(
        &self,
        agent: &Agent,
        ctx: &RunContext,
        run_dir: &Path,
        halt: Arc<AtomicBool>,
    ) -> Arc<dyn StepAgent>;

    /// Build the documented phases from `from_phase` on.
    fn build(&self, run: &mut BuildRun, from_phase: u32) -> BuildResult {
        run.build(from_phase)
    }

    /// The agent for repairs before the run, when there is one.
    fn repair(
        &self,
        agent: &Agent,
        strength: Strength,
        ctx: &RunContext,
        run_dir: &Path,
    ) -> Option<Box<dyn RepairAgent>>;

    /// The small check of an agent at its limit with no known end: one short
    /// read-only start. True when the agent answered.
    fn probe(&self, agent: &str) -> bool;

    /// The run reached a named point that starts no agent (`rebuild`,
    /// `last-commit`). XSI does nothing here; a test ends the program at one
    /// to see the run carry on.
    fn checkpoint(&self, _point: &str) {}
}

/// The project's own agents, through XSI's agent runner and the app's loop.
pub struct RealAgents {
    pub home: PathBuf,
    pub door: Arc<Door>,
}

impl Agents for RealAgents {
    fn steps(
        &self,
        agent: &Agent,
        ctx: &RunContext,
        run_dir: &Path,
        halt: Arc<AtomicBool>,
    ) -> Arc<dyn StepAgent> {
        let mut steps = RunnerSteps::new(agent.clone(), ctx.clone(), run_dir.to_path_buf());
        steps.halt = halt;
        Arc::new(steps)
    }

    fn repair(
        &self,
        agent: &Agent,
        strength: Strength,
        ctx: &RunContext,
        run_dir: &Path,
    ) -> Option<Box<dyn RepairAgent>> {
        Some(Box::new(RunnerAgent {
            agent: agent.clone(),
            strength: strength.word().to_string(),
            ctx: ctx.clone(),
            run_dir: run_dir.to_path_buf(),
        }))
    }

    fn probe(&self, agent_id: &str) -> bool {
        let Some(agent) = self.agent(agent_id) else {
            return false;
        };
        let Ok(tool) = install_tool(&self.home) else {
            return false;
        };
        let id = format!("probe-{agent_id}-{}", crate::door::random_key());
        let keys = self.door.open_run(&id);
        let ctx = RunContext {
            door: Arc::clone(&self.door),
            run: id.clone(),
            keys,
            tool: tool.clone(),
        };
        let dir = self.home.join("probes").join(&id);
        let job = agent_runner::AgentJob {
            agent,
            strength: Strength::Thrifty.word().to_string(),
            effort: None,
            prompt: format!(
                "XSI is checking whether you answer. Change nothing; only run: {}",
                agent_runner::done_command(&tool)
            ),
            folder: dir.clone(),
            read_only: true,
            extra_env: Vec::new(),
            run_dir: dir.clone(),
            step: "probe".into(),
        };
        let _ = std::fs::create_dir_all(&dir);
        let outcome = crate::repair::run_limited(&job, &ctx, PROBE_LIMIT);
        self.door.close_run(&id);
        let _ = std::fs::remove_dir_all(&dir);
        outcome == Outcome::Done
    }
}

/* ------------------------------------------------------------- one run */

/// The times a run goes by; tests make them short.
#[derive(Clone, Copy, Debug)]
pub struct RunTiming {
    pub step_limit: Duration,
    pub challenge_limit: Duration,
    pub repair_limit: Duration,
    /// How often the work clock looks while the run's steps go.
    pub tick: Duration,
}

impl Default for RunTiming {
    fn default() -> RunTiming {
        RunTiming {
            step_limit: STEP_LIMIT,
            challenge_limit: crate::run::answers::TRY_LIMIT,
            repair_limit: REPAIR_LIMIT,
            tick: LOOK_EVERY,
        }
    }
}

/// What the scheduler and every run's thread share.
pub struct Shared {
    pub home: PathBuf,
    pub clock: Arc<dyn Clock>,
    pub line: Arc<LineBook>,
    pub door: Arc<Door>,
    pub jobs: Arc<CheckJobs>,
    pub desk: Arc<Desk>,
    pub agents: Arc<dyn Agents>,
    pub skills: Skills,
    pub timing: RunTiming,
    /// The build's options besides the run (tests set the loop's timing).
    pub build: BuildOptions,
}

/// How a run's thread came out.
#[derive(Clone, Debug, PartialEq)]
pub enum RunOutcome {
    Ended(Ending),
    /// It gave up its place: a usage limit, or Stop waiting for its answer.
    Waiting,
}

/// One run on its thread.
pub struct RunJob {
    pub shared: Arc<Shared>,
    pub project: String,
    pub halt: Arc<Halt>,
}

/// The work clock while a run's steps go: it looks every tick and saves, and
/// sets the stop switch once the time limit is used up. It stops with the
/// run's thread, a crash included.
struct Ticker {
    stop: Arc<AtomicBool>,
    clock: Arc<Mutex<WorkClock>>,
}

impl Ticker {
    fn start(shared: &Shared, run_dir: &Path, hours: u32, halt: &Arc<Halt>) -> Ticker {
        let mut work = WorkClock::load(run_dir);
        work.resume(shared.clock.now().with_timezone(&Utc));
        let _ = work.save(run_dir);
        let clock = Arc::new(Mutex::new(work));
        let stop = Arc::new(AtomicBool::new(false));
        {
            let stop = Arc::clone(&stop);
            let clock = Arc::clone(&clock);
            let time = Arc::clone(&shared.clock);
            let halt = Arc::clone(halt);
            let run_dir = run_dir.to_path_buf();
            let tick = shared.timing.tick;
            thread::spawn(move || loop {
                thread::sleep(tick);
                if stop.load(Ordering::SeqCst) {
                    return;
                }
                let mut work = clock.lock().unwrap_or_else(|p| p.into_inner());
                work.look(time.now().with_timezone(&Utc));
                let _ = work.save(&run_dir);
                if work.over(hours) {
                    halt.set(HaltWhy::TimeUp);
                }
            });
        }
        Ticker { stop, clock }
    }

    /// One look now, and the time counted so far.
    fn look(&self, now: DateTime<Utc>, run_dir: &Path) -> WorkClock {
        let mut work = self.clock.lock().unwrap_or_else(|p| p.into_inner());
        work.look(now);
        let _ = work.save(run_dir);
        work.clone()
    }
}

impl Drop for Ticker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// What the steps of a run go on with.
struct Going<'a> {
    record: RunRecord,
    copy: CopyOf,
    /// The copy's folder.
    path: PathBuf,
    agent: Agent,
    on_main: CheckResult,
    /// The work clock while the steps go.
    work: Option<Arc<Mutex<WorkClock>>>,
    _desk: DeskEntry<'a>,
}

/// The run's entry at the door's desk, closed with the run's thread.
struct DeskEntry<'a> {
    shared: &'a Shared,
    id: String,
}

impl Drop for DeskEntry<'_> {
    fn drop(&mut self) {
        self.shared.desk.close(&self.id);
        self.shared.jobs.remove(&self.id);
        self.shared.door.close_run(&self.id);
    }
}

/// The run's id at the door.
fn door_id(project: &str, number: u32) -> String {
    format!("{project}-run-{number}")
}

impl RunJob {
    fn now(&self) -> DateTime<Utc> {
        self.shared.clock.now().with_timezone(&Utc)
    }

    fn end_place<'a>(&'a self, copy: Option<&'a CopyOf>) -> EndPlace<'a> {
        EndPlace {
            home: &self.shared.home,
            copy,
            line: Some(&self.shared.line),
        }
    }

    fn end(
        &self,
        record: &mut RunRecord,
        copy: Option<&CopyOf>,
        kind: EndKind,
        why: &str,
    ) -> Result<RunOutcome, String> {
        ending::end(&self.end_place(copy), record, kind, why, None, self.now())
            .map(RunOutcome::Ended)
    }

    /// End the run the steps are on, with the time its work clock counted.
    fn finish(&self, going: &mut Going, kind: EndKind, why: &str) -> Result<RunOutcome, String> {
        if let Some(work) = &going.work {
            let work = work.lock().unwrap_or_else(|p| p.into_inner());
            going.record.worked_secs = work.counted_secs;
        }
        let Going { record, copy, .. } = going;
        self.end(record, Some(copy), kind, why)
    }

    /// A new run: numbered, its log entry opened, the branch rebuilt (its
    /// repairs before the run's own time), the copy cleaned and set up, the
    /// checks on main read; then its steps.
    pub fn go(&self) -> Result<RunOutcome, String> {
        let home = &self.shared.home;
        let (projects, _) = load_projects(home);
        let Some(project) = projects.get(&self.project).cloned() else {
            self.shared
                .line
                .run_ended(&self.project)
                .map_err(|e| e.to_string())?;
            return Err(format!("The settings of {} cannot be read.", self.project));
        };
        let app = load_app(home).map_err(|e| e.to_string())?;
        let record = RunRecord::start(home, &self.project, &project, self.now())?;
        let copy = CopyOf::new(home, &app, &self.project, &project);
        self.set_up_and_go(record, copy)
    }

    /// Set the run up, then take its steps; a setup that fails ends it as
    /// Could not start.
    fn set_up_and_go(&self, mut record: RunRecord, copy: CopyOf) -> Result<RunOutcome, String> {
        let _ = self
            .shared
            .line
            .set_step(&self.project, record.number, "setup");
        match self.set_up(&mut record, &copy) {
            Ok(Ok(going)) => self.steps(going),
            Ok(Err(why)) => self.end(&mut record, Some(&copy), EndKind::CouldNotStart, &why),
            Err(why) => self.end(&mut record, Some(&copy), EndKind::CouldNotStart, &why),
        }
    }

    /// Everything before a new run's first step. `Ok(Err)` is why it could
    /// not start.
    fn set_up<'a>(
        &'a self,
        record: &mut RunRecord,
        copy: &CopyOf,
    ) -> Result<Result<Going<'a>, String>, String> {
        let home = &self.shared.home;
        let settings = record.settings.clone();
        let Some(agent) = self.shared.agents.agent(&settings.agent) else {
            return Ok(Err(format!(
                "The agent {} is not in the agent list.",
                settings.agent
            )));
        };
        let main = match newest_main(&settings, &self.project) {
            Ok(main) => main,
            Err(why) => return Ok(Err(why)),
        };
        record.main_commit = Some(main.commit.clone());
        record.main_note = main.note.clone();
        record.save(home)?;
        if let Err(why) = make_copy(copy) {
            return Ok(Err(why));
        }
        let on_main = match checks_on_main(home, copy, &settings, &main.commit) {
            Ok(on_main) => on_main,
            Err(why) => return Ok(Err(why)),
        };
        // Repairs before the run: under the run, outside its time.
        let run_dir = record.dir(home);
        let entry = self.desk_entry(record.number);
        let ctx = self.context(&entry.id)?;
        let repairer = self
            .shared
            .agents
            .repair(&agent, settings.strengths.repair, &ctx, &run_dir);
        self.shared.agents.checkpoint("rebuild");
        let built = rebuild::rebuild(&Builder {
            home,
            copy,
            project: &settings,
            main: main.commit.clone(),
            on_main: Some(on_main.clone()),
            agent: repairer.as_deref(),
            repair_limit: self.shared.timing.repair_limit,
        });
        if let Err(why) = built {
            return Ok(Err(format!("The XSI branch could not be made: {why}")));
        }
        // The rebuild wrote its own part of the file: read the run again.
        if let Some(read) = RunRecord::load(home, &self.project, record.number)? {
            let stack = read.rest.get("stack").cloned();
            if let Some(stack) = stack {
                record.rest.insert("stack".into(), stack);
            }
        }
        if let Err(why) = clean(copy, &record.number.to_string(), &settings.private_files) {
            return Ok(Err(format!("The copy could not be cleaned: {why}")));
        }
        if let Err(why) = run_setup(&copy.path(), &settings) {
            return Ok(Err(why));
        }
        record.branch_at = git::text(&copy.path(), &["rev-parse", "HEAD"]).ok();
        record.save(home)?;
        Ok(Ok(Going {
            record: record.clone(),
            path: copy.path(),
            copy: copy.clone(),
            agent,
            on_main,
            work: None,
            _desk: entry,
        }))
    }

    fn desk_entry(&self, number: u32) -> DeskEntry<'_> {
        DeskEntry {
            shared: &self.shared,
            id: door_id(&self.project, number),
        }
    }

    fn context(&self, id: &str) -> Result<RunContext, String> {
        let tool = install_tool(&self.shared.home).map_err(|e| e.to_string())?;
        Ok(RunContext {
            door: Arc::clone(&self.shared.door),
            run: id.to_string(),
            keys: self.shared.door.open_run(id),
            tool,
        })
    }

    /// Carry on run `number` after a restart, a crash, sleep that broke the
    /// agent, a lost network, a usage limit or Carry on later: back to the
    /// last finished step or phase, the half-done files put aside and the
    /// spec folder put back, the branch checked, then on.
    pub fn carry_on(&self, number: u32) -> Result<RunOutcome, String> {
        let home = &self.shared.home;
        let Some(mut record) = RunRecord::load(home, &self.project, number)? else {
            self.shared
                .line
                .run_ended(&self.project)
                .map_err(|e| e.to_string())?;
            return Err(format!("Run {number} of {} is gone.", self.project));
        };
        if let Some(ending) = record.ending.clone() {
            self.shared
                .line
                .run_ended(&self.project)
                .map_err(|e| e.to_string())?;
            return Ok(RunOutcome::Ended(ending));
        }
        let run_dir = record.dir(home);
        if let Some(said) = agent_runner::end_left_over(&run_dir) {
            record.notes.push(said);
        }
        let app = load_app(home).map_err(|e| e.to_string())?;
        let copy = CopyOf::new(home, &app, &self.project, &record.settings);
        // Cut off before its setup finished: the setup goes again.
        if record.branch_at.is_none() {
            return self.set_up_and_go(record, copy);
        }
        // Finalize's fixes are only committed by the last commit: cut off in
        // between, Finalize goes again.
        if record.build.final_commit.is_none() && record.done.contains(&Step::Finalize) {
            record.done.retain(|s| *s != Step::Finalize);
            record.build.archived = None;
        }
        let Some(agent) = self.shared.agents.agent(&record.settings.agent) else {
            let why = format!(
                "The agent {} is not in the agent list anymore.",
                record.settings.agent
            );
            return self.end(&mut record, Some(&copy), EndKind::BrokePartway, &why);
        };
        if !copy.path().join(".git").exists() {
            let why = "The project's copy is gone, so the run cannot carry on.";
            return self.end(&mut record, Some(&copy), EndKind::BrokePartway, why);
        }
        if let Err(why) = self.branch_back(&mut record, &copy) {
            return self.end(&mut record, Some(&copy), EndKind::BrokePartway, &why);
        }
        put_aside(&copy, &mut record, &run_dir)?;
        let main = record.main_commit.clone().unwrap_or_default();
        let on_main = match checks_on_main(home, &copy, &record.settings, &main) {
            Ok(on_main) => on_main,
            Err(why) => return self.end(&mut record, Some(&copy), EndKind::BrokePartway, &why),
        };
        record
            .notes
            .push("The run carried on from its last finished step.".into());
        record.save(home)?;
        let entry = self.desk_entry(number);
        self.steps(Going {
            record,
            path: copy.path(),
            copy,
            agent,
            on_main,
            work: None,
            _desk: entry,
        })
    }

    /// The branch as the last finished step left it. A commit on top of it
    /// (a phase the run was cut off in) is kept under `refs/xsi/` and taken
    /// off, so the branch holds no half phase. A branch moved elsewhere means
    /// the run cannot carry on.
    fn branch_back(&self, record: &mut RunRecord, copy: &CopyOf) -> Result<(), String> {
        let Some(at) = record.branch_at.clone() else {
            return Ok(());
        };
        let path = copy.path();
        let branch = format!("refs/heads/{BRANCH}");
        let head = git::text(&path, &["rev-parse", "--verify", "-q", &branch])
            .map_err(|_| format!("The {BRANCH} branch is gone from the copy."))?;
        if head == at {
            return Ok(());
        }
        let ahead = git::yes(&path, &["merge-base", "--is-ancestor", &at, &head]).unwrap_or(false);
        if !ahead {
            return Err(format!(
                "The {BRANCH} branch is not where the run's last finished step left it."
            ));
        }
        let kept = keep_commits(&copy.folder, &copy.name, record.number, "cut-off", &head)?;
        if !record.kept.contains(&kept) {
            record.kept.push(kept.clone());
        }
        git::git(&path, &["update-ref", &branch, &at, &head]).map_err(|e| e.to_string())?;
        record.notes.push(format!(
            "A commit made after the run's last finished step was taken off the {BRANCH} branch and kept under {kept}."
        ));
        Ok(())
    }

    /// The steps from where the run stands to its end.
    fn steps(&self, mut going: Going) -> Result<RunOutcome, String> {
        let home = &self.shared.home;
        let number = going.record.number;
        let run_dir = going.record.dir(home);
        let id = door_id(&self.project, number);
        let ctx = self.context(&id)?;
        let models = self
            .shared
            .agents
            .models(&going.agent, &going.record.settings.strengths)?;
        let rules = write_rules(&run_dir, &fill_rules(&ctx.tool, &models)?)?;
        let check_file =
            guard::write_check_file(home, &id, &self.shared.door.url(), &ctx.keys.check)
                .map_err(|e| e.to_string())?;
        let quick_check = guard::check_command(&ctx.tool, &check_file);
        let step_agent = self
            .shared
            .agents
            .steps(&going.agent, &ctx, &run_dir, self.halt.flag());
        let hours = going.record.settings.limits.hours;
        let ticker = Ticker::start(&self.shared, &run_dir, hours, &self.halt);
        going.work = Some(Arc::clone(&ticker.clock));
        let outcome = self.stages(
            &mut going,
            &ctx,
            &models,
            &rules,
            &quick_check,
            &step_agent,
            &ticker,
        );
        let work = ticker.look(self.now(), &run_dir);
        drop(ticker);
        if going.record.ending.is_none() {
            going.record.worked_secs = work.counted_secs;
            let _ = going.record.save(home);
        }
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    fn stages(
        &self,
        going: &mut Going,
        ctx: &RunContext,
        models: &Models,
        rules: &Path,
        quick_check: &str,
        step_agent: &Arc<dyn StepAgent>,
        ticker: &Ticker,
    ) -> Result<RunOutcome, String> {
        let home = &self.shared.home;
        let run_dir = going.record.dir(home);
        let id = ctx.run.clone();
        loop {
            let work = ticker.look(self.now(), &run_dir);
            going.record.worked_secs = work.counted_secs;
            if work.over(going.record.settings.limits.hours) {
                self.halt.set(HaltWhy::TimeUp);
            }
            if self.halt.why().is_some() {
                return self.halted(going);
            }
            let _ = self.shared.line.set_step(
                &self.project,
                going.record.number,
                going.record.step.map_or("idea", Step::word),
            );
            if going.record.done.contains(&Step::Build) {
                break;
            }
            // From the idea, or the last finished step, to documented phases.
            let reached = {
                let mut drive = self.drive(going, step_agent, models, &id);
                drive.drive()?
            };
            match reached {
                Reached::Documented { .. } => {}
                Reached::Ended(ending) => {
                    return self.finish(going, ending.kind, &ending.reason);
                }
                Reached::Failed(failure) => match self.failed(going, failure)? {
                    Some(outcome) => return Ok(outcome),
                    None => continue,
                },
            }
            // The build, from the first phase not built yet.
            let from = going
                .record
                .build
                .phases
                .iter()
                .map(|p| p.phase)
                .max()
                .map_or(1, |n| n + 1);
            let path = going.copy.path();
            let base = going
                .record
                .build
                .base
                .clone()
                .or_else(|| git::text(&path, &["rev-parse", "HEAD"]).ok())
                .unwrap_or_default();
            self.shared.jobs.put(
                &id,
                CheckJob {
                    copy: path.clone(),
                    project: going.record.settings.clone(),
                    base,
                },
            );
            let mut options = self.shared.build.clone();
            options.halt = Some(self.halt.flag());
            let result = {
                let mut run = BuildRun {
                    home,
                    record: &mut going.record,
                    copy: &path,
                    agent: going.agent.clone(),
                    ctx: ctx.clone(),
                    rules: rules.to_path_buf(),
                    quick_check: quick_check.to_string(),
                    main_checks: going.on_main.clone(),
                    options,
                };
                self.shared.agents.build(&mut run, from)
            };
            if let Some(outcome) = self.got_out(going)? {
                return Ok(outcome);
            }
            let strength = going
                .record
                .retry
                .as_ref()
                .filter(|n| n.step == Step::Build)
                .map(|n| n.strength)
                .unwrap_or(going.record.settings.strengths.build);
            let failure = match result {
                BuildResult::Finished { .. } => None,
                BuildResult::AtLimit { message, until, .. } => Some(Tried::AtLimit {
                    agent: going.record.settings.agent.clone(),
                    said: message,
                    until: until.map(|u| u.with_timezone(&Utc)),
                }),
                BuildResult::Stopped { .. } if self.halt.why().is_some() => {
                    return self.halted(going);
                }
                BuildResult::Stopped {
                    cause, phase, line, ..
                } if cause == "critical" => {
                    let why = format!(
                        "Phase {phase} left a Critical finding after its review rounds. {line}"
                    );
                    return self.finish(going, EndKind::BrokePartway, &why);
                }
                BuildResult::Stopped { cause, line, .. } if cause == "quick-check" => {
                    Some(Tried::RuleBroken(line))
                }
                BuildResult::Stopped { line, .. } => Some(Tried::PhaseStopped(line)),
            };
            if let Some(tried) = failure {
                let failure = Failure {
                    step: Step::Build,
                    tried,
                    strength,
                };
                match self.failed(going, failure)? {
                    Some(outcome) => return Ok(outcome),
                    None => continue,
                }
            }
        }

        // After the last phase: the checks, Finalize and XSI's last commit.
        loop {
            if self.halt.why().is_some() {
                return self.halted(going);
            }
            let on_main = going.on_main.clone();
            let failure = {
                let mut drive = self.drive(going, step_agent, models, &id);
                if !drive.record.done.contains(&Step::Checks) {
                    drive.check_after_build(&on_main)?.err()
                } else if !drive.record.done.contains(&Step::Finalize) {
                    drive.finalize()?.err()
                } else if drive.record.build.final_commit.is_none() {
                    self.shared.agents.checkpoint("last-commit");
                    drive.last_commit()?.err()
                } else {
                    None
                }
            };
            if let Some(failure) = failure {
                match self.failed(going, failure)? {
                    Some(outcome) => return Ok(outcome),
                    None => continue,
                }
            }
            if going.record.build.final_commit.is_some() {
                break;
            }
        }
        if let Some(outcome) = self.got_out(going)? {
            return Ok(outcome);
        }
        self.finish(going, EndKind::Finished, "Every step finished.")
    }

    fn drive<'a>(
        &'a self,
        going: &'a mut Going,
        agent: &Arc<dyn StepAgent>,
        models: &'a Models,
        id: &str,
    ) -> Drive<'a> {
        Drive {
            home: &self.shared.home,
            record: &mut going.record,
            copy: &going.path,
            agent: Arc::clone(agent),
            skills: &self.shared.skills,
            models,
            desk: Some((&self.shared.desk, id.to_string())),
            step_limit: self.shared.timing.step_limit,
            challenge_limit: self.shared.timing.challenge_limit,
            outside_seen: None,
        }
    }

    /// Whether something of the run is already on a server: if so, it stops
    /// at once.
    fn got_out(&self, going: &mut Going) -> Result<Option<RunOutcome>, String> {
        if going.record.commits.is_empty() {
            return Ok(None);
        }
        match outside::something_got_out(&going.record.settings, &going.record.commits) {
            GotOut::Nothing => Ok(None),
            GotOut::Unknown(lines) => {
                for line in lines {
                    if !going.record.notes.contains(&line) {
                        going.record.notes.push(line);
                    }
                }
                Ok(None)
            }
            GotOut::Out(lines) => {
                let why = format!("{GOT_OUT_FIRST} {}", lines.join(" "));
                self.halt.set(HaltWhy::GotOut(why));
                self.halted(going).map(Some)
            }
        }
    }

    /// The run was asked to stop: by the person, its time limit, or
    /// something that got out.
    fn halted(&self, going: &mut Going) -> Result<RunOutcome, String> {
        match self.halt.why() {
            Some(HaltWhy::TimeUp) | None => {
                let why = format!(
                    "The run's time limit of {} hours ran out.",
                    going.record.settings.limits.hours
                );
                self.finish(going, EndKind::BrokePartway, &why)
            }
            Some(HaltWhy::GotOut(why)) => self.finish(going, EndKind::BrokePartway, &why),
            Some(HaltWhy::Stop) => {
                // The agent ended at once; the place goes, and the run waits
                // for the answer.
                going.record.notes.push("You pressed Stop.".into());
                if let Some(work) = &going.work {
                    going.record.worked_secs =
                        work.lock().unwrap_or_else(|p| p.into_inner()).counted_secs;
                }
                going.record.save(&self.shared.home)?;
                self.shared
                    .line
                    .wait_to_carry_on(&self.project, None, true)
                    .map_err(|e| e.to_string())?;
                Ok(RunOutcome::Waiting)
            }
        }
    }

    /// A failed try: again, a wait for the limit, or the end. `None` goes on
    /// with the next try.
    fn failed(&self, going: &mut Going, failure: Failure) -> Result<Option<RunOutcome>, String> {
        if self.halt.why().is_some() {
            return self.halted(going).map(Some);
        }
        let home = &self.shared.home;
        let key = failure.step.word().to_string();
        let tries = going.record.failures.get(&key).copied().unwrap_or(0) + 1;
        let next = next_try(failure.step, &failure.tried, tries, failure.strength);
        // A usage limit, or something that got out, is no failure of the step.
        if matches!(next, Next::Again { .. } | Next::Fail { .. }) {
            going.record.failures.insert(key, tries);
        }
        match next {
            Next::Again { strength, reason } => {
                going.record.notes.push(format!(
                    "{} It goes again with a fresh agent at {}.",
                    failure.words(),
                    strength.label()
                ));
                going.record.retry = Some(RetryNote {
                    step: failure.step,
                    reason,
                    strength,
                });
                let run_dir = going.record.dir(home);
                put_aside(&going.copy, &mut going.record, &run_dir)?;
                going.record.save(home)?;
                Ok(None)
            }
            Next::Wait { agent, until, said } => {
                going.record.notes.push(format!(
                    "{} The run gave up its place until the agent is back.",
                    failure.words()
                ));
                if let Some(work) = &going.work {
                    going.record.worked_secs =
                        work.lock().unwrap_or_else(|p| p.into_inner()).counted_secs;
                }
                going.record.save(home)?;
                let line = &self.shared.line;
                line.limit_reached(&agent, until, &said)
                    .map_err(|e| e.to_string())?;
                line.wait_to_carry_on(
                    &self.project,
                    until.map(|u| u + Span::minutes(AFTER_LIMIT_MINUTES)),
                    false,
                )
                .map_err(|e| e.to_string())?;
                Ok(Some(RunOutcome::Waiting))
            }
            Next::Fail { ending, why } => self.finish(going, ending, &why).map(Some),
            Next::StopNow { why } => {
                self.halt
                    .set(HaltWhy::GotOut(format!("{GOT_OUT_FIRST} {why}")));
                self.halted(going).map(Some)
            }
        }
    }
}

/* ---------------------------------------------------------- the scheduler */

/// A run going on its thread.
struct Thread {
    halt: Arc<Halt>,
    handle: JoinHandle<Result<RunOutcome, String>>,
}

/// The loop that ties it together.
pub struct Scheduler {
    pub shared: Arc<Shared>,
    threads: Mutex<BTreeMap<String, Thread>>,
    poke: Sender<()>,
    poked: Mutex<Receiver<()>>,
    /// What each run that ended on its thread came to, newest last.
    pub finished: Mutex<Vec<(String, Result<RunOutcome, String>)>>,
}

impl Scheduler {
    /// Open the line (runs it says were going now wait to carry on) and get
    /// ready to look.
    pub fn new(shared: Shared) -> Arc<Scheduler> {
        let (poke, poked) = channel();
        Arc::new(Scheduler {
            shared: Arc::new(shared),
            threads: Mutex::new(BTreeMap::new()),
            poke,
            poked: Mutex::new(poked),
            finished: Mutex::new(Vec::new()),
        })
    }

    fn threads(&self) -> MutexGuard<'_, BTreeMap<String, Thread>> {
        self.threads.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn now(&self) -> DateTime<Utc> {
        self.shared.clock.now().with_timezone(&Utc)
    }

    /// Something happened: look again now.
    pub fn poke(&self) {
        let _ = self.poke.send(());
    }

    /// Look once a minute and after every poke, until `done` says so.
    pub fn run(self: &Arc<Self>, done: impl Fn(&Scheduler) -> bool) {
        loop {
            if let Err(why) = self.tick() {
                plan2code_app_lib::log::line(&format!("XSI: {why}"));
            }
            if done(self) {
                return;
            }
            let poked = self.poked.lock().unwrap_or_else(|p| p.into_inner());
            let _ = poked.recv_timeout(LOOK_EVERY);
            while poked.try_recv().is_ok() {}
        }
    }

    /// Whether a run of `project` is going on a thread.
    pub fn is_going(&self, project: &str) -> bool {
        self.threads()
            .get(project)
            .is_some_and(|t| !t.handle.is_finished())
    }

    /// Wait until no run is going on a thread.
    pub fn wait_idle(&self) {
        loop {
            let handles: Vec<String> = self.threads().keys().cloned().collect();
            if handles.is_empty() {
                return;
            }
            if self.threads().values().all(|t| t.handle.is_finished()) {
                let _ = self.reap();
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// One look: finished threads, runs waiting too long, agents at a limit
    /// with no known end, then the line's decision, each start on a thread.
    pub fn tick(&self) -> Result<(), String> {
        self.reap()?;
        let home = &self.shared.home;
        let line = &self.shared.line;
        let app = load_app(home).map_err(|e| e.to_string())?;
        let (projects, _) = load_projects(home);
        line.look(&projects).map_err(|e| e.to_string())?;
        self.cut_off()?;
        self.check_limits();
        let waiting_runs: BTreeMap<String, u32> = projects
            .keys()
            .map(|name| {
                let waiting = rebuild::load_runs(home, name)
                    .map(|runs| {
                        runs.values()
                            .filter(|r| {
                                r.stack.place == rebuild::Place::OnStack && !r.stack.approved
                            })
                            .count() as u32
                    })
                    .unwrap_or(0);
                (name.clone(), waiting)
            })
            .collect();
        let usage = BTreeMap::new();
        let held = Default::default();
        let decision = line
            .next(
                line::Settings {
                    app: &app,
                    projects: &projects,
                },
                World {
                    usage: &usage,
                    waiting_runs: &waiting_runs,
                    held_projects: &held,
                },
            )
            .map_err(|e| e.to_string())?;
        for start in decision.start {
            self.start(&start.project, start.kind);
        }
        Ok(())
    }

    fn start(&self, project: &str, kind: Kind) {
        let halt = Arc::new(Halt::default());
        let job = RunJob {
            shared: Arc::clone(&self.shared),
            project: project.to_string(),
            halt: Arc::clone(&halt),
        };
        let poke = self.poke.clone();
        let handle = thread::spawn(move || {
            let outcome = match kind {
                Kind::CarryOn { run: Some(number) } => job.carry_on(number),
                _ => job.go(),
            };
            let _ = poke.send(());
            outcome
        });
        self.threads()
            .insert(project.to_string(), Thread { halt, handle });
    }

    /// Join the threads that ended. One that died (a crash) leaves its run
    /// waiting to carry on, as a restart would.
    fn reap(&self) -> Result<(), String> {
        let done: Vec<String> = self
            .threads()
            .iter()
            .filter(|(_, t)| t.handle.is_finished())
            .map(|(p, _)| p.clone())
            .collect();
        for project in done {
            let Some(thread) = self.threads().remove(&project) else {
                continue;
            };
            let outcome = match thread.handle.join() {
                Ok(outcome) => outcome,
                Err(_) => {
                    let _ = self.shared.line.wait_to_carry_on(&project, None, false);
                    Err("The run's thread died; it carries on from its last finished step.".into())
                }
            };
            if let Err(why) = &outcome {
                plan2code_app_lib::log::line(&format!("XSI: {project}: {why}"));
                // XSI's own trouble ends the run, so it never holds its place.
                let state = self.shared.line.state();
                if state.running.iter().any(|r| r.project == project) {
                    self.end_waiting(&project, None, EndKind::BrokePartway, why, None)?;
                }
            }
            self.finished
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push((project, outcome));
        }
        Ok(())
    }

    /// End a run that is not on a thread: one that waits.
    fn end_waiting(
        &self,
        project: &str,
        number: Option<u32>,
        kind: EndKind,
        why: &str,
        answer: Option<StopAnswer>,
    ) -> Result<(), String> {
        let home = &self.shared.home;
        let line = &self.shared.line;
        let state = line.state();
        let number = number.or_else(|| {
            state
                .carrying
                .iter()
                .find(|c| c.project == project)
                .and_then(|c| c.run)
                .or_else(|| {
                    state
                        .running
                        .iter()
                        .find(|r| r.project == project)
                        .and_then(|r| r.run)
                })
        });
        let record = match number {
            Some(n) => RunRecord::load(home, project, n)?,
            None => None,
        };
        let Some(mut record) = record else {
            return line.run_ended(project).map_err(|e| e.to_string());
        };
        let app = load_app(home).map_err(|e| e.to_string())?;
        let copy = CopyOf::new(home, &app, project, &record.settings);
        ending::end(
            &EndPlace {
                home,
                copy: Some(&copy),
                line: Some(line),
            },
            &mut record,
            kind,
            why,
            answer,
            self.now(),
        )?;
        Ok(())
    }

    /// Runs that waited 24 hours in all end: Cut off, or after a Stop,
    /// Stopped by you as Not now. Time in line does not count.
    fn cut_off(&self) -> Result<(), String> {
        let now = self.now();
        let state = self.shared.line.state();
        for carry in state.carrying {
            if self.is_going(&carry.project) || carry.waited(now) < Span::hours(MOST_WAITING_HOURS)
            {
                continue;
            }
            if carry.on_request {
                self.end_waiting(
                    &carry.project,
                    carry.run,
                    EndKind::StoppedByYou,
                    "Stopped and not carried on within 24 hours, so it counts as Not now.",
                    Some(StopAnswer::NotNow),
                )?;
            } else {
                self.end_waiting(
                    &carry.project,
                    carry.run,
                    EndKind::CutOff,
                    "It waited 24 hours in all to carry on.",
                    None,
                )?;
            }
        }
        Ok(())
    }

    /// The small check of each agent at its limit with no known end, every
    /// few hours, on a thread of its own.
    fn check_limits(&self) {
        let now = self.now();
        let state = self.shared.line.state();
        for limit in state.limits {
            if limit.until.is_some() {
                continue;
            }
            let last = limit.checked.unwrap_or(limit.since);
            if now - last < Span::hours(LIMIT_CHECK_HOURS) {
                continue;
            }
            if self.shared.line.limit_checked(&limit.agent).is_err() {
                continue;
            }
            let shared = Arc::clone(&self.shared);
            let poke = self.poke.clone();
            thread::spawn(move || {
                if shared.agents.probe(&limit.agent) {
                    let _ = shared.line.limit_over(&limit.agent);
                    let _ = poke.send(());
                }
            });
        }
    }

    /// Stop: the agent ends at once, and the run waits for the answer to
    /// Carry on later, Wrong idea or Not now, giving up its place. False when
    /// no run of the project is going or waiting.
    pub fn stop(&self, project: &str) -> Result<bool, String> {
        if let Some(thread) = self.threads().get(project) {
            thread.halt.set(HaltWhy::Stop);
            return Ok(true);
        }
        self.shared
            .line
            .hold_for_answer(project)
            .map_err(|e| e.to_string())
    }

    /// The answer after Stop. `None` (skipped) is Not now. Carry on later
    /// waits until the person asks it to go on, for up to 24 hours.
    pub fn answer_stop(&self, project: &str, answer: Option<StopAnswer>) -> Result<(), String> {
        let answer = answer.unwrap_or(StopAnswer::NotNow);
        let state = self.shared.line.state();
        let Some(carry) = state.carrying.iter().find(|c| c.project == project) else {
            return Err(format!("No stopped run of {project} waits for an answer."));
        };
        match answer {
            StopAnswer::CarryOnLater => {
                if let Some(n) = carry.run {
                    if let Some(mut record) = RunRecord::load(&self.shared.home, project, n)? {
                        record.stop_answer = Some(StopAnswer::CarryOnLater);
                        record.save(&self.shared.home)?;
                    }
                }
                Ok(())
            }
            StopAnswer::WrongIdea | StopAnswer::NotNow => self.end_waiting(
                project,
                carry.run,
                EndKind::StoppedByYou,
                match answer {
                    StopAnswer::WrongIdea => "You stopped it: a wrong idea.",
                    _ => "You stopped it: not now.",
                },
                Some(answer),
            ),
        }
    }

    /// A stopped run with Carry on later goes on: first in line.
    pub fn carry_on_now(&self, project: &str) -> Result<(), String> {
        self.shared
            .line
            .carry_on(project)
            .map_err(|e| e.to_string())?;
        self.poke();
        Ok(())
    }

    /// Run now, as the window's button does; `yes` answers its question.
    pub fn run_now(&self, project: &str, yes: bool) -> Result<Pressed, String> {
        let home = &self.shared.home;
        let app = load_app(home).map_err(|e| e.to_string())?;
        let (projects, _) = load_projects(home);
        let usage = BTreeMap::new();
        let waiting = BTreeMap::new();
        let held = Default::default();
        let pressed = self
            .shared
            .line
            .press_run_now(
                project,
                yes,
                line::Settings {
                    app: &app,
                    projects: &projects,
                },
                World {
                    usage: &usage,
                    waiting_runs: &waiting,
                    held_projects: &held,
                },
            )
            .map_err(|e| e.to_string())?;
        self.poke();
        Ok(pressed)
    }
}

/* ------------------------------------------------------- the command line */

/// Add a project from a `project.json` file: saved under a name made from
/// its folder. The name.
pub fn add_project_file(home: &Path, file: &Path) -> Result<String, String> {
    let text = std::fs::read_to_string(file)
        .map_err(|e| format!("{} could not be read: {e}", file.display()))?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("{} is not JSON: {e}", file.display()))?;
    // A file written by XSI holds its schema; one written by hand may not.
    let value = match value {
        serde_json::Value::Object(mut map) => {
            map.remove("schema");
            serde_json::Value::Object(map)
        }
        other => other,
    };
    let project: ProjectSettings = serde_json::from_value(value)
        .map_err(|e| format!("{} is not a project's settings: {e}", file.display()))?;
    if !project.folder.is_dir() {
        return Err(format!(
            "The project's folder {} is not there.",
            project.folder.display()
        ));
    }
    let name = project_name(home, &project.folder);
    save_project(home, &name, &project).map_err(|e| e.to_string())?;
    Ok(name)
}

/// One run of `project` with no window: Run now, then look until it ends.
/// What it came to.
pub fn run_one(scheduler: &Arc<Scheduler>, project: &str) -> Result<RunOutcome, String> {
    match scheduler.run_now(project, true)? {
        Pressed::InLine => {}
        Pressed::Ask(question) => return Err(question),
        Pressed::Refused(why) => return Err(why),
    }
    let ended = |s: &Scheduler| {
        s.finished
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .any(|(p, outcome)| p == project && !matches!(outcome, Ok(RunOutcome::Waiting)))
    };
    scheduler.run(|s| ended(s) && !s.is_going(project));
    scheduler
        .finished
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .rev()
        .find(|(p, _)| p == project)
        .map(|(_, outcome)| outcome.clone())
        .unwrap_or_else(|| Err("The run did not end.".into()))
}
