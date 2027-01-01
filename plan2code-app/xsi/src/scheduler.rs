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

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use chrono::{DateTime, Duration as Span, Utc};
use plan2code_app_lib::agents::{find_agent, Agent};
use plan2code_app_lib::loop_driver::{strength_rows_for, Strength};
use plan2code_app_lib::loop_mark;

use crate::agent_runner::{self, Outcome, RunContext};
use crate::agent_test;
use crate::approve;
use crate::checks::{checks_on_main, CheckResult};
use crate::clock::Clock;
use crate::door::{install_tool, ControlStatus, Door, RunStatus};
use crate::git;
use crate::guard::{self, CheckJob, CheckJobs};
use crate::line::{self, Kind, LineBook, Pressed, World};
use crate::main_branch::newest_main;
use crate::outside::{self, GotOut, GOT_OUT_FIRST};
use crate::project_check::BRANCH;
use crate::project_copy::{clean, make_copy, run_setup, CopyOf};
use crate::rebuild::{self, keep_commits, Builder};
use crate::repair::{RepairAgent, RunnerAgent, StopsAtLimit, REPAIR_LIMIT};
use crate::run::answers::Desk;
use crate::run::ending::{self, EndKind, EndPlace, StopAnswer};
use crate::run::infographic::Drawing;
use crate::run::loop_host::{BuildOptions, BuildResult, BuildRun};
use crate::run::prompts::{fill_rules, resolve_models, write_rules, Models};
use crate::run::record::{Ending, RetryNote, RunRecord};
use crate::run::retry::{
    next_try, put_aside, Next, Tried, WorkClock, AFTER_LIMIT_MINUTES, LIMIT_CHECK_HOURS,
    MOST_WAITING_HOURS,
};
use crate::run::steps::{Announce, Drive, Failure, Reached, RunnerSteps, StepAgent, STEP_LIMIT};
use crate::run::{Skills, Step};
use crate::settings::{
    load_app, load_projects, project_name, save_project, ProjectSettings, Strengths,
};
use crate::update;
use crate::usage;

/// How often the scheduler looks when nothing happens.
pub const LOOK_EVERY: Duration = Duration::from_secs(60);
/// How long the small check of an agent at its limit may take.
pub const PROBE_LIMIT: Duration = Duration::from_secs(3 * 60);

/* ------------------------------------------------------------- stopping */

/// How long an answer to Stop waits for the run to have stopped; after that it
/// is kept, and given when the run has.
const STOP_LIMIT: Duration = Duration::from_secs(20);

/// Why a stopped setup came to nothing; the run's halt says the rest.
const STOPPED: &str = "The run was stopped.";

/// Why a run was asked to stop.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HaltWhy {
    /// The person pressed Stop.
    Stop,
    /// The run's time limit ran out.
    TimeUp,
    /// Something of the run is already on a server.
    GotOut(String),
    /// XSI is quitting: the run waits and carries on when it opens again.
    Quit,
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

/// Why no run may start with an agent now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NotReady {
    /// The run could not start: why, in plain words.
    Failed(String),
    /// The agent is at its usage limit: the run waits for its end.
    AtLimit {
        said: String,
        until: Option<DateTime<Utc>>,
    },
}

impl From<String> for NotReady {
    fn from(why: String) -> NotReady {
        NotReady::Failed(why)
    }
}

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
        halt: Arc<AtomicBool>,
    ) -> Option<Box<dyn RepairAgent>>;

    /// The agent's short test in the copy at `folder`, when the agent changed
    /// since it last passed. Why no run may start with it, when it fails.
    fn test(&self, _agent: &Agent, _folder: &Path, _halt: Arc<AtomicBool>) -> Result<(), NotReady> {
        Ok(())
    }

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
        halt: Arc<AtomicBool>,
    ) -> Option<Box<dyn RepairAgent>> {
        Some(Box::new(RunnerAgent {
            agent: agent.clone(),
            strength: strength.word().to_string(),
            ctx: ctx.clone(),
            run_dir: run_dir.to_path_buf(),
            halt,
        }))
    }

    fn test(&self, agent: &Agent, folder: &Path, halt: Arc<AtomicBool>) -> Result<(), NotReady> {
        let file = agent_test::tests_file(&self.home);
        let version = agent_test::agent_version(agent);
        let tool =
            install_tool(&self.home).map_err(|e| format!("xsi.mjs could not be written: {e}"))?;
        let mut limit = None;
        let tested = agent_test::test_before_run(agent, &file, version, || {
            let id = format!("test-{}", crate::door::random_key());
            let keys = self.door.open_run(&id);
            let ctx = RunContext {
                door: Arc::clone(&self.door),
                run: id.clone(),
                keys,
                tool,
            };
            let dir = self.home.join("probes").join(&id);
            let result = agent_test::short_test_until(agent, folder, &dir, &ctx, &halt);
            self.door.close_run(&id);
            let _ = std::fs::remove_dir_all(&dir);
            // A usage limit is no verdict on the agent: nothing is kept.
            limit = result.as_ref().and_then(|r| {
                r.at_limit()
                    .map(|(said, until)| (said.to_string(), until.map(|u| u.with_timezone(&Utc))))
            });
            result.filter(|_| limit.is_none())
        });
        if let Some((said, until)) = limit {
            return Err(NotReady::AtLimit { said, until });
        }
        match tested {
            Some(record) if !record.passed => Err(NotReady::Failed(format!(
                "{} changed since its last short test, or did not pass it, and did not pass it now: {}",
                agent.label(),
                record.reason.unwrap_or_default()
            ))),
            _ => Ok(()),
        }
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
        let rows = plan2code_app_lib::loop_driver::strength_rows_for(&agent);
        let outcome = match agent_runner::probe_job(agent, &rows, &dir, &tool) {
            Ok(job) => crate::repair::run_limited(&job, &ctx, PROBE_LIMIT, &Default::default()),
            Err(why) => Outcome::Crashed(why),
        };
        self.door.close_run(&id);
        if outcome != Outcome::Done {
            plan2code_app_lib::log::line(&format!(
                "XSI: {agent_id} did not answer the check of its usage limit: {outcome:?}"
            ));
        }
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
    /// How long an answer to Stop waits for the run to have stopped.
    pub stop_limit: Duration,
}

impl Default for RunTiming {
    fn default() -> RunTiming {
        RunTiming {
            step_limit: STEP_LIMIT,
            challenge_limit: crate::run::answers::TRY_LIMIT,
            repair_limit: REPAIR_LIMIT,
            tick: LOOK_EVERY,
            stop_limit: STOP_LIMIT,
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
    /// Wakes the scheduler's look.
    pub poke: Sender<()>,
    /// Counts each step or built phase announced, for the window.
    pub moved: Arc<AtomicU64>,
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
    /// The person's folder as the last step left it.
    outside_seen: Option<outside::Snapshot>,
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
    /// What the step driver and the build tell when a step begins or a phase
    /// is built: the line's step is written, the count of moves goes up and
    /// the scheduler looks.
    fn announcer(&self, number: u32) -> Announce {
        let line = Arc::clone(&self.shared.line);
        let project = self.project.clone();
        let moved = Arc::clone(&self.moved);
        let poke = self.poke.clone();
        Arc::new(move |word: &str| {
            let _ = line.set_step(&project, number, word);
            moved.fetch_add(1, Ordering::SeqCst);
            let _ = poke.send(());
        })
    }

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
        let set_up = self.set_up(&mut record, &copy);
        // Stopped meanwhile: whatever the setup came to, the run waits for the
        // answer, and a setup cut short goes again when it carries on.
        if self.halt.why().is_some() {
            drop(set_up);
            return self.halted_at(&mut record, &copy, None);
        }
        match set_up {
            Ok(Ok(going)) => self.steps(going),
            Ok(Err(NotReady::AtLimit { said, until })) => {
                record.notes.push(format!(
                    "The agent reached its usage limit in the setup: {said} The run gave up its place until the agent is back."
                ));
                record.save(&self.shared.home)?;
                let agent = record.settings.agent.clone();
                self.wait_for_limit(&agent, until, &said)
            }
            Ok(Err(NotReady::Failed(why))) => {
                self.end(&mut record, Some(&copy), EndKind::CouldNotStart, &why)
            }
            Err(why) => self.end(&mut record, Some(&copy), EndKind::CouldNotStart, &why),
        }
    }

    /// Everything before a new run's first step. `Ok(Err)` is why it could
    /// not start, or that it was stopped: Stop is looked for between the parts.
    fn set_up<'a>(
        &'a self,
        record: &mut RunRecord,
        copy: &CopyOf,
    ) -> Result<Result<Going<'a>, NotReady>, String> {
        let home = &self.shared.home;
        let settings = record.settings.clone();
        let Some(agent) = self.shared.agents.agent(&settings.agent) else {
            return Ok(Err(format!(
                "The agent {} is not in the agent list.",
                settings.agent
            )
            .into()));
        };
        let main = match newest_main(&settings, &self.project) {
            Ok(main) => main,
            Err(why) => return Ok(Err(why.into())),
        };
        record.main_commit = Some(main.commit.clone());
        record.main_note = main.note.clone();
        record.save(home)?;
        let stopped = || self.halt.why().is_some();
        if stopped() {
            return Ok(Err(STOPPED.to_string().into()));
        }
        if let Err(why) = make_copy(copy) {
            return Ok(Err(why.into()));
        }
        let line = self.shared.line.state();
        let going = line.running.iter().map(|r| (&r.project, r.run));
        let waiting = line.carrying.iter().map(|c| (&c.project, c.run));
        let open: Vec<u32> = going
            .chain(waiting)
            .filter(|(project, _)| **project == self.project)
            .filter_map(|(_, run)| run)
            .chain([record.number])
            .collect();
        if let Err(why) = ending::take_left_work_off(home, copy, &open) {
            return Ok(Err(why.into()));
        }
        let on_main = match checks_on_main(home, copy, &settings, &main.commit) {
            Ok(on_main) => on_main,
            Err(why) => return Ok(Err(why.into())),
        };
        record.on_main = Some(on_main.clone());
        if stopped() {
            return Ok(Err(STOPPED.to_string().into()));
        }
        // Repairs before the run: under the run, outside its time.
        let run_dir = record.dir(home);
        let entry = self.desk_entry(record.number);
        let ctx = self.context(&entry.id)?;
        let repairer = self.shared.agents.repair(
            &agent,
            settings.strengths.repair,
            &ctx,
            &run_dir,
            self.halt.flag(),
        );
        let repairer = repairer.as_deref().map(StopsAtLimit::new);
        self.shared.agents.checkpoint("rebuild");
        let built = rebuild::rebuild(&Builder {
            home,
            copy,
            project: &settings,
            main: main.commit.clone(),
            on_main: Some(on_main.clone()),
            agent: repairer.as_ref().map(|r| r as &dyn RepairAgent),
            repair_limit: self.shared.timing.repair_limit,
        });
        // No run was set aside for it: the setup goes again after the limit.
        if let Some((said, until)) = repairer.as_ref().and_then(StopsAtLimit::limit) {
            return Ok(Err(NotReady::AtLimit { said, until }));
        }
        if let Err(why) = built {
            return Ok(Err(
                format!("The XSI branch could not be made: {why}").into()
            ));
        }
        // The rebuild wrote its own part of the file: read the run again.
        if let Some(read) = RunRecord::load(home, &self.project, record.number)? {
            let stack = read.rest.get("stack").cloned();
            if let Some(stack) = stack {
                record.rest.insert("stack".into(), stack);
            }
        }
        if stopped() {
            return Ok(Err(STOPPED.to_string().into()));
        }
        if let Err(why) = self
            .shared
            .agents
            .test(&agent, &copy.path(), self.halt.flag())
        {
            return Ok(Err(why));
        }
        if stopped() {
            return Ok(Err(STOPPED.to_string().into()));
        }
        if let Err(why) = clean(copy, &record.number.to_string(), &settings.private_files) {
            return Ok(Err(format!("The copy could not be cleaned: {why}").into()));
        }
        if stopped() {
            return Ok(Err(STOPPED.to_string().into()));
        }
        if let Err(why) = run_setup(&copy.path(), &settings) {
            return Ok(Err(why.into()));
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
            outside_seen: None,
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
        record.notes.extend(agent_runner::end_left_over(&run_dir));
        let app = load_app(home).map_err(|e| e.to_string())?;
        let copy = CopyOf::new(home, &app, &self.project, &record.settings);
        if let Some(why) = record.got_out.clone() {
            return self.end(&mut record, Some(&copy), EndKind::BrokePartway, &why);
        }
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
        let on_main = match record.on_main.clone() {
            Some(on_main) => on_main,
            // A run set up by an earlier version.
            None => match checks_on_main(home, &copy, &record.settings, &main) {
                Ok(on_main) => on_main,
                Err(why) => return self.end(&mut record, Some(&copy), EndKind::BrokePartway, &why),
            },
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
            outside_seen: None,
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
        // Also for a run that carries on after its build.
        self.drive(going, step_agent, models, &id).open_desk();
        // What the person did before the run, or while it waited, is theirs.
        going.outside_seen = outside::note(&going.record.settings.folder).ok();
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
                let reached = drive.drive();
                let seen = drive.outside_seen.take();
                going.outside_seen = seen;
                reached?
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
            let from = next_phase(&going.record);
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
            let announce = self.announcer(going.record.number);
            let result = {
                let mut run = BuildRun {
                    home,
                    record: &mut going.record,
                    copy: &path,
                    checks: Arc::clone(&self.shared.jobs),
                    agent: going.agent.clone(),
                    ctx: ctx.clone(),
                    rules: rules.to_path_buf(),
                    quick_check: quick_check.to_string(),
                    main_checks: going.on_main.clone(),
                    options,
                    announce: Some(announce),
                };
                self.shared.agents.build(&mut run, from)
            };
            self.compare_outside(going, step_agent, models, &id, Step::Build)?;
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
                let step = if drive.record.done.contains(&Step::Checks) {
                    Step::Finalize
                } else {
                    Step::Checks
                };
                let ended = if !drive.record.done.contains(&Step::Checks) {
                    drive.check_after_build(&on_main).map(Result::err)
                } else if !drive.record.done.contains(&Step::Finalize) {
                    drive.finalize().map(Result::err)
                } else if drive.record.build.final_commit.is_none() {
                    self.shared.agents.checkpoint("last-commit");
                    drive.last_commit().map(Result::err)
                } else {
                    Ok(None)
                };
                // XSI's own checks ran in between, with no agent to compare after.
                drive.compare_outside(step);
                let seen = drive.outside_seen.take();
                going.outside_seen = seen;
                ended?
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
        // The run is safe on its branch: the picture of its idea comes last.
        if going.record.infographic.is_none() {
            let drawn = {
                let mut drive = self.drive(going, step_agent, models, &id);
                let drawn = drive.draw_infographic();
                let seen = drive.outside_seen.take();
                going.outside_seen = seen;
                drawn
            };
            let why = match self.halt.why() {
                // Out of time, a run whose work is done is still finished.
                Some(HaltWhy::TimeUp) => drawn
                    .is_err()
                    .then(|| "the run's time limit ran out.".to_string()),
                // It is drawn when the run carries on.
                Some(_) if drawn.is_err() => return self.halted(going),
                _ => drawn.err(),
            };
            going.record.infographic = Some(Drawing {
                drawn: why.is_none(),
                why: why.unwrap_or_default(),
            });
            going.record.save(&self.shared.home)?;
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
        let announce = self.announcer(going.record.number);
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
            outside_seen: going.outside_seen.take(),
            announce: Some(announce),
        }
    }

    /// List what changed in the person's folder during `step`, which ran
    /// without a [`Drive`] of its own.
    fn compare_outside(
        &self,
        going: &mut Going,
        agent: &Arc<dyn StepAgent>,
        models: &Models,
        id: &str,
        step: Step,
    ) -> Result<(), String> {
        let mut drive = self.drive(going, agent, models, id);
        drive.compare_outside(step);
        let seen = drive.outside_seen.take();
        going.outside_seen = seen;
        going.record.save(&self.shared.home)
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
                self.stop_got_out(going, why).map(Some)
            }
        }
    }

    /// Stop at once for work found on a server, the reason saved first.
    fn stop_got_out(&self, going: &mut Going, why: String) -> Result<RunOutcome, String> {
        going.record.got_out = Some(why.clone());
        let _ = going.record.save(&self.shared.home);
        self.halt.set(HaltWhy::GotOut(why));
        self.halted(going)
    }

    /// The run was asked to stop: by the person, its time limit, or
    /// something that got out.
    fn halted(&self, going: &mut Going) -> Result<RunOutcome, String> {
        let worked = going
            .work
            .as_ref()
            .map(|work| work.lock().unwrap_or_else(|p| p.into_inner()).counted_secs);
        let Going { record, copy, .. } = going;
        self.halted_at(record, copy, worked)
    }

    /// [`RunJob::halted`] from anywhere in the run, its setup included, which
    /// has no work clock yet.
    fn halted_at(
        &self,
        record: &mut RunRecord,
        copy: &CopyOf,
        worked: Option<f64>,
    ) -> Result<RunOutcome, String> {
        if let Some(secs) = worked {
            record.worked_secs = secs;
        }
        match self.halt.why() {
            Some(HaltWhy::TimeUp) | None => {
                let why = format!(
                    "The run's time limit of {} hours ran out.",
                    record.settings.limits.hours
                );
                self.end(record, Some(copy), EndKind::BrokePartway, &why)
            }
            Some(HaltWhy::GotOut(why)) => self.end(record, Some(copy), EndKind::BrokePartway, &why),
            Some(HaltWhy::Quit) => {
                record.save(&self.shared.home)?;
                self.shared
                    .line
                    .wait_to_carry_on(&self.project, None, false)
                    .map_err(|e| e.to_string())?;
                Ok(RunOutcome::Waiting)
            }
            Some(HaltWhy::Stop) => {
                // The agent ended at once; the place goes, and the run waits
                // for the answer.
                record.notes.push("You pressed Stop.".into());
                // A new Stop asks its question again.
                record.stop_answer = None;
                record.save(&self.shared.home)?;
                self.shared
                    .line
                    .wait_to_carry_on(&self.project, None, true)
                    .map_err(|e| e.to_string())?;
                Ok(RunOutcome::Waiting)
            }
        }
    }

    /// The agent is at its usage limit: the run gives up its place until then.
    fn wait_for_limit(
        &self,
        agent: &str,
        until: Option<DateTime<Utc>>,
        said: &str,
    ) -> Result<RunOutcome, String> {
        let line = &self.shared.line;
        line.limit_reached(agent, until, said)
            .map_err(|e| e.to_string())?;
        line.wait_to_carry_on(
            &self.project,
            until.map(|u| u + Span::minutes(AFTER_LIMIT_MINUTES)),
            false,
        )
        .map_err(|e| e.to_string())?;
        Ok(RunOutcome::Waiting)
    }

    /// A failed try: again, a wait for the limit, or the end. `None` goes on
    /// with the next try.
    fn failed(&self, going: &mut Going, failure: Failure) -> Result<Option<RunOutcome>, String> {
        if self.halt.why().is_some() {
            return self.halted(going).map(Some);
        }
        let home = &self.shared.home;
        // Each phase of the build has its own tries, as each step has.
        let key = match failure.step {
            Step::Build => format!("build-phase-{}", next_phase(&going.record)),
            step => step.word().to_string(),
        };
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
                // A commit the failed try left on the branch (an agent's own,
                // which the guard may have refused) would fail every try after.
                if failure.step == Step::Build {
                    self.branch_back(&mut going.record, &going.copy)?;
                }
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
                self.wait_for_limit(&agent, until, &said).map(Some)
            }
            Next::Fail { ending, why } => self.finish(going, ending, &why).map(Some),
            Next::StopNow { why } => self
                .stop_got_out(going, format!("{GOT_OUT_FIRST} {why}"))
                .map(Some),
        }
    }
}

/* ---------------------------------------------------------- the scheduler */

/// The first phase the run has not built.
fn next_phase(record: &RunRecord) -> u32 {
    let built = |n: &u32| record.build.phases.iter().any(|p| p.phase == *n);
    (1..).find(|n| !built(n)).unwrap_or(1)
}

/// See [`Scheduler::keep_busy`].
struct KeptBusy<'a>(&'a Scheduler, String);

impl Drop for KeptBusy<'_> {
    fn drop(&mut self) {
        self.0.busy().remove(&self.1);
    }
}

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
    /// Steps and built phases the runs announced, counted: the window is told
    /// when it moves.
    moved: Arc<AtomicU64>,
    /// Projects whose copy the window is using (a test, a try, suggestions):
    /// no run starts in them meanwhile.
    busy: Mutex<BTreeSet<String>>,
    /// Quit is waiting for the run going: no new turn starts.
    draining: AtomicBool,
    /// The door's finish-then-quit is waiting for the run going; the door's
    /// keep-running takes this one back, never the person's own Quit.
    door_draining: AtomicBool,
    /// What each run that ended on its thread came to, newest last.
    pub finished: Mutex<Vec<(String, Result<RunOutcome, String>)>>,
    /// Runs whose end could not be written, with why they ended.
    not_ended: Mutex<BTreeMap<String, (Option<u32>, String)>>,
    /// What the window is at work on now: each piece's project and start.
    window_work: Mutex<BTreeMap<u64, (String, DateTime<Utc>)>>,
    /// The console home whose loop marks hold a project's turn back (the
    /// Plan2Code app's `loop_mark.rs`); `None` reads no marks.
    marks_home: Mutex<Option<PathBuf>>,
    /// Each project's folder and git's common folder for it, by name, kept
    /// from the last look: the marks and the app's `busy` call are matched
    /// against it without asking git again.
    places: Mutex<BTreeMap<String, Place>>,
    /// Reads the installed skills' version: no run starts while it differs
    /// from XSI's own. `None` compares nothing (tests).
    skills_version: Mutex<Option<SkillsVersion>>,
    /// Whether an update XSI started is on its way: no run starts meanwhile,
    /// since the update would cut it off unasked.
    updating: Mutex<Updating>,
}

/// Tells whether an update XSI started is still going.
pub type Updating = Arc<dyn Fn() -> bool + Send + Sync>;

/// Reads the installed skills' version, `None` when it cannot be read.
pub type SkillsVersion = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// Where a project is on disk, as the loop marks name it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Place {
    /// The folder as the settings give it.
    pub folder: PathBuf,
    /// The same, made canonical, when it can be.
    pub canonical: Option<PathBuf>,
    /// Git's common folder for it, so a worktree of the project matches too.
    pub common: Option<PathBuf>,
}

impl Place {
    fn of(folder: &Path) -> Place {
        Place {
            folder: folder.to_path_buf(),
            canonical: std::fs::canonicalize(folder).ok(),
            common: loop_mark::common_dir(folder),
        }
    }

    /// Whether `folder` or `common` (either may be missing) names this place.
    pub fn is(&self, folder: Option<&Path>, common: Option<&Path>) -> bool {
        let same = |a: Option<&PathBuf>, b: Option<&Path>| {
            a.zip(b).is_some_and(|(a, b)| loop_mark::same_place(a, b))
        };
        same(self.common.as_ref(), common) || same(self.canonical.as_ref(), folder)
    }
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
            moved: Arc::default(),
            busy: Mutex::new(BTreeSet::new()),
            window_work: Mutex::default(),
            draining: AtomicBool::new(false),
            door_draining: AtomicBool::new(false),
            finished: Mutex::new(Vec::new()),
            not_ended: Mutex::default(),
            marks_home: Mutex::new(None),
            places: Mutex::new(BTreeMap::new()),
            skills_version: Mutex::new(None),
            updating: Mutex::new(Arc::new(update::updating)),
        })
    }

    /// Compare XSI's version with the skills' that `read` gives, at every
    /// look: while they differ no run starts.
    pub fn compare_versions(&self, read: SkillsVersion) {
        *self
            .skills_version
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(read);
    }

    /// Ask `read` whether an update is on its way, in place of XSI's own
    /// helper process (tests).
    pub fn updating_by(&self, read: Updating) {
        *self.updating.lock().unwrap_or_else(|p| p.into_inner()) = read;
    }

    /// Whether an update XSI started is on its way.
    pub fn is_updating(&self) -> bool {
        let read = self
            .updating
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        read()
    }

    /// XSI's version and the skills', when they differ.
    pub fn versions_differ(&self) -> Option<update::Mismatch> {
        let read = self
            .skills_version
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()?;
        update::mismatch(update::XSI_VERSION, read().as_deref())
    }

    /// What the door's `status` call tells: the run going that started
    /// first (else what the window is at work on), and whether XSI is waiting for it to quit.
    pub fn door_status(&self) -> ControlStatus {
        let line = self.shared.line.state();
        let run = line
            .running
            .iter()
            .min_by_key(|run| run.started)
            .map(|run| RunStatus {
                project: run.project.clone(),
                step: if run.step.is_empty() {
                    "starting".to_string()
                } else {
                    run.step.clone()
                },
                started: run.started,
                window: false,
            })
            // An approval or a repair cut off halfway is as bad as a run cut
            // off, so whoever wants to quit XSI hears of it the same way.
            .or_else(|| {
                self.window_work()
                    .values()
                    .next()
                    .map(|(project, started)| RunStatus {
                        project: project.clone(),
                        step: WINDOW_STEP.to_string(),
                        started: *started,
                        window: true,
                    })
            });
        ControlStatus {
            run,
            draining: self.is_draining(),
        }
    }

    /// Hold a project's turn while a Plan2Code loop's mark under
    /// `console_home` names it. XSI's own loops leave no mark.
    pub fn watch_loop_marks(&self, console_home: PathBuf) {
        *self.marks_home.lock().unwrap_or_else(|p| p.into_inner()) = Some(console_home);
    }

    /// Bring the places up to date with the settings: git is asked only for a
    /// project that is new or whose folder changed.
    fn update_places(&self, projects: &BTreeMap<String, ProjectSettings>) {
        let known = self
            .places
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let mut fresh = BTreeMap::new();
        for (name, own) in projects {
            // A place missing a part (git was slow, the folder not there yet)
            // is asked again on the next look.
            let place = match known.get(name) {
                Some(place)
                    if place.folder == own.folder
                        && place.canonical.is_some()
                        && place.common.is_some() =>
                {
                    place.clone()
                }
                _ => Place::of(&own.folder),
            };
            fresh.insert(name.clone(), place);
        }
        *self.places.lock().unwrap_or_else(|p| p.into_inner()) = fresh;
    }

    /// The projects a held loop mark names: the same folder, or the same
    /// repository through git's common folder (a worktree counts too).
    pub fn loop_held(&self, projects: &BTreeMap<String, ProjectSettings>) -> BTreeSet<String> {
        self.update_places(projects);
        let home = self
            .marks_home
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let Some(home) = home else {
            return BTreeSet::new();
        };
        let marks = loop_mark::held_marks(&home);
        if marks.is_empty() {
            return BTreeSet::new();
        }
        let places = self.places.lock().unwrap_or_else(|p| p.into_inner());
        places
            .iter()
            .filter(|(_, place)| {
                marks
                    .iter()
                    .any(|m| place.is(Some(&m.project), Some(&m.common_dir)))
            })
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// The step of the run going on the project at `folder` (or in the
    /// repository whose common folder is `common`), from memory: `None` when
    /// no run of it is going.
    pub fn busy_step(&self, folder: Option<&Path>, common: Option<&Path>) -> Option<String> {
        let line = self.shared.line.state();
        let places = self.places.lock().unwrap_or_else(|p| p.into_inner());
        line.running
            .iter()
            .find(|run| {
                places
                    .get(&run.project)
                    .is_some_and(|place| place.is(folder, common))
            })
            .map(|run| {
                if run.step.is_empty() {
                    "starting".to_string()
                } else {
                    run.step.clone()
                }
            })
    }

    fn busy(&self) -> MutexGuard<'_, BTreeSet<String>> {
        self.busy.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The projects the window is using.
    pub fn window_projects(&self) -> BTreeSet<String> {
        self.busy().clone()
    }

    /// Start no new run from here on: Quit is waiting for the one going.
    pub fn drain(&self) {
        self.draining.store(true, Ordering::SeqCst);
    }

    /// Start no new run from here on: the door's finish-then-quit is waiting
    /// for the one going.
    pub fn drain_for_door(&self) {
        self.door_draining.store(true, Ordering::SeqCst);
    }

    /// Take back [`Scheduler::drain_for_door`]: turns start again, unless the
    /// person's own Quit ([`Scheduler::drain`]) is waiting too.
    pub fn undrain(&self) {
        self.door_draining.store(false, Ordering::SeqCst);
        self.poke();
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::SeqCst) || self.door_draining.load(Ordering::SeqCst)
    }

    /// Whether any run is going on a thread.
    pub fn any_going(&self) -> bool {
        self.threads().values().any(|t| !t.handle.is_finished())
    }

    /// End every agent going, their runs left to carry on later, and wait up
    /// to `limit` for the threads to say so.
    pub fn quit_runs(&self, limit: Duration) {
        self.drain();
        for thread in self.threads().values() {
            thread.halt.set(HaltWhy::Quit);
        }
        let until = std::time::Instant::now() + limit;
        while self.any_work() && std::time::Instant::now() < until {
            thread::sleep(Duration::from_millis(50));
        }
        self.settle_ended();
    }

    /// Whether a run is going, or something the person pressed in the window (an
    /// approval, a repair, a test): Quit asks first, and an update waits.
    pub fn any_work(&self) -> bool {
        self.any_going() || !self.window_work().is_empty()
    }

    fn window_work(&self) -> MutexGuard<'_, BTreeMap<u64, (String, DateTime<Utc>)>> {
        self.window_work.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The window works on `project` until this is dropped.
    pub fn working(self: &Arc<Self>, project: &str) -> Working {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        self.window_work()
            .insert(id, (project.to_string(), Utc::now()));
        Working {
            scheduler: Arc::clone(self),
            id,
        }
    }

    /// Keep `project`'s copy to the window until the hold is dropped. Refused
    /// while a run of it is going or waits to carry on, since its unfinished
    /// work is in that copy.
    pub fn hold(self: &Arc<Self>, project: &str) -> Result<Hold, String> {
        let mut busy = self.busy();
        let line = self.shared.line.state();
        if self.is_going(project)
            || line.running.iter().any(|r| r.project == project)
            || line.carrying.iter().any(|c| c.project == project)
        {
            return Err("A run of this project is not over. Try again when it has ended.".into());
        }
        if !busy.insert(project.to_string()) {
            return Err("XSI is already busy with this project. Wait for that to end.".into());
        }
        Ok(Hold {
            _working: self.working(project),
            scheduler: Arc::clone(self),
            project: project.to_string(),
        })
    }

    fn threads(&self) -> MutexGuard<'_, BTreeMap<String, Thread>> {
        self.threads.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn now(&self) -> DateTime<Utc> {
        self.shared.clock.now().with_timezone(&Utc)
    }

    /// Something happened: look again now.
    /// How many steps and built phases the runs have announced so far.
    pub fn moved(&self) -> u64 {
        self.moved.load(Ordering::SeqCst)
    }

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
        self.end_again();
        let home = &self.shared.home;
        let line = &self.shared.line;
        let app = load_app(home).map_err(|e| e.to_string())?;
        let (projects, _) = load_projects(home);
        line.look(&projects).map_err(|e| e.to_string())?;
        self.cut_off();
        self.check_limits();
        // Runs already going go on; no new one starts on other versions, or
        // while an update is on its way.
        if self.is_draining() || self.is_updating() || self.versions_differ().is_some() {
            return Ok(());
        }
        let waiting_runs = waiting_counts(home, &projects);
        let usage = usage::last_known(home, self.now());
        let loops = self.loop_held(&projects);
        // Kept locked until the starts are made, so no hold slips in between.
        let held = self.busy();
        let decision = line
            .next(
                line::Settings {
                    app: &app,
                    projects: &projects,
                },
                World {
                    usage: &usage,
                    waiting_runs: &waiting_runs,
                    held_projects: &loops,
                    window_projects: &held,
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
            poke: self.poke.clone(),
            moved: Arc::clone(&self.moved),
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

    fn not_ended(&self) -> MutexGuard<'_, BTreeMap<String, (Option<u32>, String)>> {
        self.not_ended.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `project`'s copy for XSI itself until this is dropped; none while the
    /// window has it.
    fn keep_busy(&self, project: &str) -> Option<KeptBusy<'_>> {
        self.busy()
            .insert(project.to_string())
            .then(|| KeptBusy(self, project.to_string()))
    }

    /// Try again to end the runs whose end could not be written (a full disk),
    /// so none of them holds its place until XSI starts again.
    fn end_again(&self) {
        let left = self.not_ended().clone();
        for (project, (number, why)) in left {
            // Its next run writes this one's end first, before its rebuild.
            if self.is_going(&project) {
                continue;
            }
            // Not while the window works in the copy, and it waits for this.
            let Some(_busy) = self.keep_busy(&project) else {
                continue;
            };
            let state = self.shared.line.state();
            let holds = state.running.iter().any(|r| r.project == project);
            let another = state
                .running
                .iter()
                .any(|r| r.project == project && r.run != number)
                || state
                    .carrying
                    .iter()
                    .any(|c| c.project == project && c.run != number);
            let ended = number.is_some_and(|n| {
                matches!(RunRecord::load(&self.shared.home, &project, n), Ok(Some(record)) if record.ending.is_some())
            });
            if another {
                // The place is that run's now, so it is not freed here.
                if ended {
                    self.not_ended().remove(&project);
                }
                continue;
            }
            if ended && !holds {
                self.not_ended().remove(&project);
                continue;
            }
            match self.end_waiting(&project, number, EndKind::BrokePartway, &why, None) {
                Ok(()) => {
                    self.not_ended().remove(&project);
                }
                // The place goes all the same, so the other projects go on.
                Err(_) if holds => {
                    let _ = self.shared.line.run_ended(&project);
                }
                Err(_) => {}
            }
        }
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
                // Work already on a server is no finished run, whatever error
                // kept its end from being written.
                let why = match thread.halt.why() {
                    Some(HaltWhy::GotOut(got_out)) => got_out,
                    _ => why.clone(),
                };
                if let Some(running) = state.running.iter().find(|r| r.project == project) {
                    // Not even its end could be written: the place is freed
                    // all the same, so the other projects go on.
                    if let Err(e) =
                        self.end_waiting(&project, None, EndKind::BrokePartway, &why, None)
                    {
                        plan2code_app_lib::log::line(&format!(
                            "XSI: {project}: its run could not be ended: {e}"
                        ));
                        if let Err(e) = self.shared.line.run_ended(&project) {
                            plan2code_app_lib::log::line(&format!(
                                "XSI: {project}: its place could not be freed, tried again at the next look: {e}"
                            ));
                        }
                        self.not_ended().insert(project.clone(), (running.run, why));
                    }
                }
            }
            self.finished
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push((project, outcome));
        }
        // Answers to Stop given before the run had stopped, some of them
        // before XSI last quit. One that fails is tried again at the next look.
        for carry in self.shared.line.state().carrying {
            if let Some(answer) = carry.answer {
                if let Err(e) = self.give_answer(&carry.project, answer) {
                    plan2code_app_lib::log::line(&format!("XSI: {}: {e}", carry.project));
                }
            }
        }
        Ok(())
    }

    /// Act on every run that ended, before XSI quits.
    pub fn settle_ended(&self) {
        if let Err(why) = self.reap() {
            plan2code_app_lib::log::line(&format!("XSI: {why}"));
        }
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
    fn cut_off(&self) {
        let now = self.now();
        let state = self.shared.line.state();
        for carry in state.carrying {
            if self.is_going(&carry.project) || carry.waited(now) < Span::hours(MOST_WAITING_HOURS)
            {
                continue;
            }
            let ended = if carry.on_request {
                self.end_waiting(
                    &carry.project,
                    carry.run,
                    EndKind::StoppedByYou,
                    "Stopped and not carried on within 24 hours, so it counts as Not now.",
                    Some(StopAnswer::NotNow),
                )
            } else {
                self.end_waiting(
                    &carry.project,
                    carry.run,
                    EndKind::CutOff,
                    "It waited 24 hours in all to carry on.",
                    None,
                )
            };
            // Tried again at the next look; the other projects go on.
            if let Err(e) = ended {
                plan2code_app_lib::log::line(&format!(
                    "XSI: {}: its run could not be ended: {e}",
                    carry.project
                ));
            }
        }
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
            // Saved too: XSI may quit before the run has stopped.
            if thread.halt.why() == Some(HaltWhy::Stop) {
                self.shared
                    .line
                    .note_stop(project, None)
                    .map_err(|e| e.to_string())?;
            }
            return Ok(true);
        }
        self.shared
            .line
            .hold_for_answer(project)
            .map_err(|e| e.to_string())
    }

    /// Whether a run of `project` is still on its way to a stop.
    fn is_stopping(&self, project: &str) -> bool {
        self.threads()
            .get(project)
            .is_some_and(|t| t.halt.why() == Some(HaltWhy::Stop) && !t.handle.is_finished())
    }

    /// The answer after Stop. `None` (skipped) is Not now. Carry on later
    /// waits until the person asks it to go on, for up to 24 hours.
    pub fn answer_stop(&self, project: &str, answer: Option<StopAnswer>) -> Result<(), String> {
        let answer = answer.unwrap_or(StopAnswer::NotNow);
        // The question opens as soon as Stop is pressed, and the run is only
        // noted as waiting once its agent has ended.
        let until = std::time::Instant::now() + self.shared.timing.stop_limit;
        while self.is_stopping(project) && std::time::Instant::now() < until {
            thread::sleep(Duration::from_millis(50));
        }
        // Its checks or its setup command still go: the answer is saved with
        // the run and given once it has stopped (see `reap`).
        if self.is_stopping(project)
            && self
                .shared
                .line
                .note_stop(project, Some(answer))
                .map_err(|e| e.to_string())?
        {
            return Ok(());
        }
        self.give_answer(project, answer)
    }

    /// The answer for a run that has stopped.
    fn give_answer(&self, project: &str, answer: StopAnswer) -> Result<(), String> {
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
                self.shared
                    .line
                    .answer_given(project)
                    .map_err(|e| e.to_string())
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
        let usage = usage::last_known(home, self.now());
        let waiting = waiting_counts(home, &projects);
        let loops = self.loop_held(&projects);
        let held = self.busy().clone();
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
                    held_projects: &loops,
                    window_projects: &held,
                },
            )
            .map_err(|e| e.to_string())?;
        self.poke();
        Ok(pressed)
    }
}

/// Let the door answer the Plan2Code app's `busy` call from `scheduler`'s
/// memory: the step of the run going on that project, if one is.
pub fn answer_busy(scheduler: &Arc<Scheduler>) {
    let weak = Arc::downgrade(scheduler);
    scheduler.shared.door.set_busy(Arc::new(
        move |folder: Option<&Path>, common: Option<&Path>| {
            weak.upgrade()?.busy_step(folder, common)
        },
    ));
}

/// A project the window is using; see [`Scheduler::hold`].
pub struct Hold {
    _working: Working,
    scheduler: Arc<Scheduler>,
    project: String,
}

impl Drop for Hold {
    fn drop(&mut self) {
        self.scheduler.busy().remove(&self.project);
        self.scheduler.poke();
    }
}

/// Something the person pressed in the window is at work; see
/// [`Scheduler::working`].
pub struct Working {
    scheduler: Arc<Scheduler>,
    id: u64,
}

impl Drop for Working {
    fn drop(&mut self) {
        self.scheduler.window_work().remove(&self.id);
    }
}

/// The step the door tells while no run is going and the window is at work.
const WINDOW_STEP: &str = "something you asked for in its window";

/// Runs waiting for the person's approval, by project.
fn waiting_counts(
    home: &Path,
    projects: &BTreeMap<String, ProjectSettings>,
) -> BTreeMap<String, u32> {
    projects
        .keys()
        .map(|name| {
            let waiting = approve::waiting_runs(home, name)
                .map(|runs| runs.len() as u32)
                .unwrap_or(0);
            (name.clone(), waiting)
        })
        .collect()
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
    if let Some(mismatch) = scheduler.versions_differ() {
        return Err(mismatch.line());
    }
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
