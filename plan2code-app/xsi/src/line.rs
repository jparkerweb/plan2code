//! The line: which run may start now, and why the others wait. Everything a
//! restart must not lose is in `line.json`, and [`decide`] is a pure function
//! of that state, the settings and the time.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use chrono::{DateTime, Duration, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use crate::clock::Clock;
use crate::run::ending::StopAnswer;
use crate::schedule::due_turns;
use crate::settings::{AppSettings, ProjectSettings};
use crate::store::{read_json, write_json, StoreError, Stored};
use crate::usage::Usage;

/// The caller looks once a minute: a longer gap than this between two looks
/// means the computer slept or XSI was not running.
pub const GAP_MINUTES: i64 = 3;
/// How long after waking or signing in a missed turn is run.
pub const CATCH_UP_MINUTES: i64 = 10;

/* ---------------------------------------------------------------- the file */

/// A turn waiting in line. A project has at most one.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub project: String,
    /// It makes up for missed turns, so another sleep starts its wait over.
    pub catch_up: bool,
    /// When it comes up; a catch-up turn's is still ahead.
    pub came_up: DateTime<Utc>,
}

/// A Run now press that has not started yet.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Press {
    pub project: String,
    pub at: DateTime<Utc>,
    /// The person said yes to running past the usage number.
    pub over_usage_ok: bool,
    /// The person said yes to running past the limit of waiting runs.
    pub over_waiting_ok: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Running {
    pub project: String,
    /// The run's number, once the run has one.
    pub run: Option<u32>,
    pub agent: String,
    pub step: String,
    pub started: DateTime<Utc>,
    /// What it waited before, since the 24 hours are for the whole run.
    #[serde(default)]
    pub waited_seconds: i64,
    /// The person pressed Stop and the run is still on its way there: it waits
    /// to be asked, also when XSI ends first.
    #[serde(default)]
    pub stopped: bool,
    /// Their answer, when it came before the run had stopped.
    #[serde(default)]
    pub answer: Option<StopAnswer>,
}

/// A run in the middle of its work that gave up its place.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Carrying {
    pub project: String,
    pub run: Option<u32>,
    pub agent: String,
    pub step: String,
    pub started: DateTime<Utc>,
    pub since: DateTime<Utc>,
    /// The earliest it can go on, when that is known.
    pub until: Option<DateTime<Utc>>,
    /// Stopped with Carry on later: it waits to be asked.
    pub on_request: bool,
    pub asked: bool,
    /// Since when it could go on: the time from here is time in line, which
    /// counts toward no limit of the run.
    pub ready_since: Option<DateTime<Utc>>,
    /// Time in line from earlier stretches, before something held it again.
    #[serde(default)]
    pub in_line_seconds: i64,
    /// What the run waited the times before, in seconds.
    #[serde(default)]
    pub waited_seconds: i64,
    /// An answer to Stop that still has to be acted on.
    #[serde(default)]
    pub answer: Option<StopAnswer>,
}

impl Carrying {
    /// The waiting that counts toward the run's limit, all of it.
    pub fn waited(&self, now: DateTime<Utc>) -> Duration {
        self.ready_since.unwrap_or(now) - self.since - Duration::seconds(self.in_line_seconds)
            + Duration::seconds(self.waited_seconds)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLimit {
    pub agent: String,
    pub since: DateTime<Utc>,
    pub until: Option<DateTime<Utc>>,
    /// What the agent last said about it.
    pub said: String,
    /// When a small check last asked whether it is back, for a limit with
    /// no known end.
    #[serde(default)]
    pub checked: Option<DateTime<Utc>>,
}

/// The pause for everything. An ended one is kept, so turns that passed during
/// it are never caught up.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pause {
    pub since: DateTime<Utc>,
    /// `None` is until the person turns it back on.
    pub until: Option<DateTime<Utc>>,
}

impl Pause {
    pub fn covers(&self, at: DateTime<Utc>) -> bool {
        at >= self.since && self.until.is_none_or(|until| at < until)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PauseLength {
    Hours(u32),
    Day,
    Week,
    UntilResumed,
}

/// Why a turn did not run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Skip {
    Paused,
    Off,
    Running,
    AlreadyInLine,
    Missed,
}

impl Skip {
    pub fn words(self) -> &'static str {
        match self {
            Skip::Paused => "XSI was paused",
            Skip::Off => "the project was switched off",
            Skip::Running => "a run of the project was going",
            Skip::AlreadyInLine => "a turn was already in line",
            Skip::Missed => "the computer was asleep or XSI was not running",
        }
    }
}

/// Skipped turns of one project for one reason, for one grouped line.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub project: String,
    pub why: Skip,
    pub count: u32,
    pub first: DateTime<Utc>,
    pub last: DateTime<Utc>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LineState {
    pub last_look: Option<DateTime<Utc>>,
    pub running: Vec<Running>,
    pub carrying: Vec<Carrying>,
    pub presses: Vec<Press>,
    pub turns: Vec<Turn>,
    pub limits: Vec<AgentLimit>,
    pub pause: Option<Pause>,
    pub last_run: BTreeMap<String, DateTime<Utc>>,
    pub skipped: Vec<Skipped>,
}

impl Stored for LineState {
    const SCHEMA: u32 = 1;
}

impl LineState {
    /// A run of the project is going, or waits in the middle.
    fn busy(&self, project: &str) -> bool {
        self.running.iter().any(|r| r.project == project)
            || self.carrying.iter().any(|c| c.project == project)
    }

    fn paused_at(&self, at: DateTime<Utc>) -> bool {
        self.pause.as_ref().is_some_and(|pause| pause.covers(at))
    }

    fn limit_on(&self, agent: &str, now: DateTime<Utc>) -> Option<&AgentLimit> {
        self.limits
            .iter()
            .find(|limit| limit.agent == agent && limit.until.is_none_or(|until| until > now))
    }

    fn skip(&mut self, project: &str, why: Skip, at: DateTime<Utc>) {
        match self
            .skipped
            .iter_mut()
            .find(|s| s.project == project && s.why == why)
        {
            Some(skipped) => {
                skipped.count += 1;
                skipped.first = skipped.first.min(at);
                skipped.last = skipped.last.max(at);
            }
            None => self.skipped.push(Skipped {
                project: project.to_string(),
                why,
                count: 1,
                first: at,
                last: at,
            }),
        }
    }

    /// Drop what ran out: ended limits, and mark the runs that can go on.
    fn settle(&mut self, now: DateTime<Utc>) {
        let last_look = self.last_look;
        let ended: Vec<(String, DateTime<Utc>)> = self
            .limits
            .iter()
            .filter_map(|limit| Some((limit.agent.clone(), limit.until.filter(|u| *u <= now)?)))
            .collect();
        self.limits
            .retain(|limit| limit.until.is_none_or(|until| until > now));
        for carry in &mut self.carrying {
            let ready = (!carry.on_request || carry.asked)
                && carry.until.is_none_or(|until| until <= now)
                && !self.limits.iter().any(|limit| limit.agent == carry.agent);
            match carry.ready_since {
                // A computer asleep, or XSI closed, may see the end of a limit
                // days late: the wait ends when the limit did, though never
                // before the last look, which found the run still held.
                None if ready => {
                    let known = ended
                        .iter()
                        .filter(|(agent, _)| *agent == carry.agent)
                        .map(|(_, until)| *until)
                        .chain(carry.until)
                        .max()
                        .filter(|_| !carry.on_request);
                    carry.ready_since = Some(known.map_or(now, |until| {
                        until
                            .max(carry.since)
                            .max(last_look.unwrap_or(until))
                            .min(now)
                    }));
                }
                Some(since) if !ready => {
                    carry.in_line_seconds += (now - since).num_seconds();
                    carry.ready_since = None;
                }
                _ => {}
            }
        }
    }
}

/* ------------------------------------------------------------------ turns */

/// One look at the clock: the turns that came up since the last one join the
/// line or are counted as skipped. `at_start` is XSI's first look, which like
/// a sleep turns missed turns into one catch-up turn.
pub fn observe<Tz: TimeZone>(
    state: &mut LineState,
    projects: &BTreeMap<String, ProjectSettings>,
    at_start: bool,
    now: &DateTime<Tz>,
) {
    let at = now.with_timezone(&Utc);
    state.settle(at);
    let last = state.last_look.replace(at);
    let gap = at_start || last.is_none_or(|last| at - last > Duration::minutes(GAP_MINUTES));
    let catch_up_at = at + Duration::minutes(CATCH_UP_MINUTES);
    if gap {
        for turn in state.turns.iter_mut().filter(|turn| turn.catch_up) {
            turn.came_up = catch_up_at;
        }
    }
    let Some(last) = last else {
        return;
    };
    let last = last.with_timezone(&now.timezone());

    for (name, project) in projects.iter().filter(|(_, project)| project.on) {
        let Some(schedule) = &project.schedule else {
            continue;
        };
        let mut turns = Vec::new();
        for turn in due_turns(schedule, &last, now) {
            let turn = turn.with_timezone(&Utc);
            if state.paused_at(turn) {
                state.skip(name, Skip::Paused, turn);
            } else {
                turns.push(turn);
            }
        }
        if turns.is_empty() {
            continue;
        }
        let in_line = state.turns.iter().any(|turn| turn.project == *name);
        if gap {
            if !project.catch_up {
                turns
                    .iter()
                    .for_each(|turn| state.skip(name, Skip::Missed, *turn));
            } else if state.busy(name) {
                turns
                    .iter()
                    .for_each(|turn| state.skip(name, Skip::Running, *turn));
            } else if in_line {
                turns
                    .iter()
                    .for_each(|turn| state.skip(name, Skip::AlreadyInLine, *turn));
            } else {
                // However many were missed: one, once the network is back.
                state.turns.push(Turn {
                    project: name.clone(),
                    catch_up: true,
                    came_up: catch_up_at,
                });
            }
            continue;
        }
        for turn in turns {
            if state.busy(name) {
                state.skip(name, Skip::Running, turn);
            } else if state.turns.iter().any(|t| t.project == *name) {
                state.skip(name, Skip::AlreadyInLine, turn);
            } else {
                state.turns.push(Turn {
                    project: name.clone(),
                    catch_up: false,
                    came_up: turn,
                });
            }
        }
    }
}

/* -------------------------------------------------------------- the choice */

#[derive(Clone, Copy)]
pub struct Settings<'a> {
    pub app: &'a AppSettings,
    pub projects: &'a BTreeMap<String, ProjectSettings>,
}

/// What XSI knows about the world besides the line and the settings.
#[derive(Clone, Copy)]
pub struct World<'a> {
    /// Each agent's usage, by its id.
    pub usage: &'a BTreeMap<String, Usage>,
    /// Runs waiting for approval, by project.
    pub waiting_runs: &'a BTreeMap<String, u32>,
    /// Projects a Plan2Code loop is working on.
    pub held_projects: &'a BTreeSet<String>,
    /// Projects whose copy XSI's window is testing or trying a command in.
    pub window_projects: &'a BTreeSet<String>,
}

/// Why a project waits.
#[derive(Clone, Debug, PartialEq)]
pub enum Reason {
    NoPlace,
    CatchUp {
        at: DateTime<Utc>,
    },
    AgentAtLimit {
        agent: String,
        until: Option<DateTime<Utc>>,
    },
    Usage {
        window: String,
        used: f64,
        limit: u8,
    },
    WaitingRuns {
        waiting: u32,
        limit: u32,
    },
    Loop,
    /// XSI's window is using the project's copy.
    Window,
    CarryOnLater,
    NotBefore {
        at: DateTime<Utc>,
    },
    NoSettings,
}

/// A time as the person reads it: the hour today, the day too otherwise.
fn shown<Tz: TimeZone>(at: DateTime<Utc>, now: &DateTime<Tz>) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let at = at.with_timezone(&now.timezone());
    let format = if at.date_naive() == now.date_naive() {
        "%H:%M"
    } else {
        "%a %-d %b %H:%M"
    };
    at.format(format).to_string()
}

impl Reason {
    pub fn words<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> String
    where
        Tz::Offset: std::fmt::Display,
    {
        match self {
            Reason::NoPlace => "Waiting for a free place.".to_string(),
            Reason::CatchUp { at } => format!(
                "A turn was missed: it runs at {}, {CATCH_UP_MINUTES} minutes after the computer woke or XSI started.",
                shown(*at, now)
            ),
            Reason::AgentAtLimit {
                agent,
                until: Some(until),
            } => format!(
                "{agent} is at its usage limit, expected back at {}.",
                shown(*until, now)
            ),
            Reason::AgentAtLimit { agent, until: None } => {
                format!("{agent} is at its usage limit, and has not said until when.")
            }
            Reason::Usage {
                window,
                used,
                limit,
            } => format!(
                "{used:.0}% of the {window} usage limit is used (no new run from {limit}%)."
            ),
            Reason::WaitingRuns { waiting, limit } => format!(
                "Runs waiting for your approval: {waiting} (the limit is {limit})."
            ),
            Reason::Loop => "A Plan2Code loop is running on this project.".to_string(),
            Reason::Window => {
                "XSI is testing or trying a command in this project's copy.".to_string()
            }
            Reason::CarryOnLater => "Stopped: it carries on when you ask.".to_string(),
            Reason::NotBefore { at } => format!("It carries on at {}.", shown(*at, now)),
            Reason::NoSettings => "The project's settings cannot be read.".to_string(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    CarryOn { run: Option<u32> },
    RunNow,
    Scheduled,
    CatchUp,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Start {
    pub project: String,
    pub kind: Kind,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Decision {
    /// In the order they take their places.
    pub start: Vec<Start>,
    pub waiting: Vec<(String, Vec<Reason>)>,
    /// Turns to take out of the line.
    pub dropped: Vec<(Turn, Skip)>,
    /// Things worth saying that hold nothing back.
    pub notes: Vec<(String, String)>,
}

pub const NO_USAGE_NOTE: &str = "This agent does not say how much is used.";

/// The fullest usage window at or over the percentage, if any. A window whose
/// reset time has passed says nothing anymore.
fn over_usage(app: &AppSettings, usage: Option<&Usage>, now: DateTime<Utc>) -> Option<Reason> {
    if !app.usage_rule {
        return None;
    }
    usage?
        .windows
        .iter()
        .filter(|window| window.resets_at.is_none_or(|at| at > now))
        .filter_map(|window| Some((window, window.used_percent?)))
        .filter(|(_, used)| *used >= f64::from(app.usage_percent))
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(window, used)| Reason::Usage {
            window: window.name.clone(),
            used,
            limit: app.usage_percent,
        })
}

fn says_usage(usage: Option<&Usage>) -> bool {
    usage.is_some_and(|usage| usage.windows.iter().any(|w| w.used_percent.is_some()))
}

fn at_waiting_limit(
    project: &str,
    settings: &ProjectSettings,
    waiting_runs: &BTreeMap<String, u32>,
) -> Option<Reason> {
    let waiting = waiting_runs.get(project).copied().unwrap_or(0);
    let limit = settings.limits.waiting_runs;
    (waiting >= limit).then_some(Reason::WaitingRuns { waiting, limit })
}

/// Which runs start now and why the others wait. Free places go to runs
/// carrying on, then Run now, then scheduled turns; among those that came up
/// in the same minute, the project longest without a run goes first.
pub fn decide<Tz: TimeZone>(
    state: &LineState,
    settings: Settings,
    usage: &BTreeMap<String, Usage>,
    waiting_runs: &BTreeMap<String, u32>,
    held_projects: &BTreeSet<String>,
    window_projects: &BTreeSet<String>,
    now: &DateTime<Tz>,
) -> Decision {
    let at = now.with_timezone(&Utc);
    let mut decision = Decision::default();

    enum Waits<'a> {
        Carry(&'a Carrying),
        Press(&'a Press),
        Turn(&'a Turn),
    }
    // (rank, minute it came up, last run, project)
    let key = |rank: u8, came_up: DateTime<Utc>, project: &str| {
        (
            rank,
            came_up.timestamp().div_euclid(60),
            state.last_run.get(project).copied(),
            project.to_string(),
        )
    };
    let mut line = Vec::new();
    for carry in &state.carrying {
        let came_up = carry.ready_since.unwrap_or(carry.since);
        line.push((key(0, came_up, &carry.project), Waits::Carry(carry)));
    }
    for press in &state.presses {
        if !state.busy(&press.project) {
            line.push((key(1, press.at, &press.project), Waits::Press(press)));
        }
    }
    for turn in &state.turns {
        let on = settings.projects.get(&turn.project).is_some_and(|p| p.on);
        let skip = if !on {
            Some(Skip::Off)
        } else if state.paused_at(at) {
            Some(Skip::Paused)
        } else if state.busy(&turn.project) {
            Some(Skip::Running)
        } else {
            None
        };
        match skip {
            Some(why) => decision.dropped.push((turn.clone(), why)),
            // A press for the same project goes in its place.
            None if state.presses.iter().any(|p| p.project == turn.project) => {}
            None => line.push((key(2, turn.came_up, &turn.project), Waits::Turn(turn))),
        }
    }
    line.sort_by(|a, b| a.0.cmp(&b.0));

    let mut free = settings.app.places().saturating_sub(state.running.len());
    for ((_, _, _, project), waits) in line {
        let own = settings.projects.get(&project);
        let agent = match &waits {
            Waits::Carry(carry) => carry.agent.as_str(),
            _ => own.map_or("", |p| p.agent.as_str()),
        };
        let mut reasons = Vec::new();
        if own.is_none() {
            reasons.push(Reason::NoSettings);
        }
        if held_projects.contains(&project) {
            reasons.push(Reason::Loop);
        }
        if window_projects.contains(&project) {
            reasons.push(Reason::Window);
        }
        if let Some(limit) = state.limit_on(agent, at) {
            reasons.push(Reason::AgentAtLimit {
                agent: agent.to_string(),
                until: limit.until,
            });
        }
        let usage = usage.get(agent);
        let kind = match &waits {
            Waits::Carry(carry) => {
                if carry.on_request && !carry.asked {
                    reasons.push(Reason::CarryOnLater);
                }
                if let Some(until) = carry.until.filter(|until| *until > at) {
                    // An agent's limit already says when.
                    if state.limit_on(agent, at).is_none() {
                        reasons.push(Reason::NotBefore { at: until });
                    }
                }
                Kind::CarryOn { run: carry.run }
            }
            Waits::Press(press) => {
                if !press.over_usage_ok {
                    reasons.extend(over_usage(settings.app, usage, at));
                }
                if let Some(own) = own.filter(|_| !press.over_waiting_ok) {
                    reasons.extend(at_waiting_limit(&project, own, waiting_runs));
                }
                Kind::RunNow
            }
            Waits::Turn(turn) => {
                if turn.came_up > at {
                    reasons.push(Reason::CatchUp { at: turn.came_up });
                }
                reasons.extend(over_usage(settings.app, usage, at));
                if let Some(own) = own {
                    reasons.extend(at_waiting_limit(&project, own, waiting_runs));
                }
                if turn.catch_up {
                    Kind::CatchUp
                } else {
                    Kind::Scheduled
                }
            }
        };
        if settings.app.usage_rule && !matches!(kind, Kind::CarryOn { .. }) && !says_usage(usage) {
            decision
                .notes
                .push((project.clone(), NO_USAGE_NOTE.to_string()));
        }
        if reasons.is_empty() && free == 0 {
            reasons.push(Reason::NoPlace);
        }
        if reasons.is_empty() {
            free -= 1;
            decision.start.push(Start { project, kind });
        } else {
            decision.waiting.push((project, reasons));
        }
    }
    decision
}

/// Make the state match a decision: started runs are running, dropped turns
/// are counted.
pub fn apply(state: &mut LineState, decision: &Decision, settings: Settings, now: DateTime<Utc>) {
    for (turn, why) in &decision.dropped {
        state.turns.retain(|t| t.project != turn.project);
        state.skip(&turn.project, *why, turn.came_up);
    }
    for start in &decision.start {
        let project = &start.project;
        let running = match start.kind {
            Kind::CarryOn { .. } => {
                let Some(i) = state.carrying.iter().position(|c| c.project == *project) else {
                    continue;
                };
                let carry = state.carrying.remove(i);
                let waited_seconds = carry.waited(now).num_seconds();
                Running {
                    project: carry.project,
                    run: carry.run,
                    agent: carry.agent,
                    step: carry.step,
                    started: carry.started,
                    waited_seconds,
                    stopped: false,
                    answer: None,
                }
            }
            kind => {
                state.presses.retain(|p| p.project != *project);
                if let Some(i) = state.turns.iter().position(|t| t.project == *project) {
                    let turn = state.turns.remove(i);
                    if kind == Kind::RunNow {
                        state.skip(project, Skip::Running, turn.came_up);
                    }
                }
                Running {
                    project: project.clone(),
                    run: None,
                    agent: settings
                        .projects
                        .get(project)
                        .map(|p| p.agent.clone())
                        .unwrap_or_default(),
                    step: String::new(),
                    started: now,
                    waited_seconds: 0,
                    stopped: false,
                    answer: None,
                }
            }
        };
        state.last_run.insert(project.clone(), now);
        state.running.push(running);
    }
}

/* ----------------------------------------------------------------- Run now */

/// What a Run now press came to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pressed {
    /// It is in line.
    InLine,
    /// One question naming every reason to ask; a yes presses again.
    Ask(String),
    Refused(String),
}

fn press<Tz: TimeZone>(
    state: &mut LineState,
    project: &str,
    yes: bool,
    settings: Settings,
    world: World,
    now: &DateTime<Tz>,
) -> Pressed
where
    Tz::Offset: std::fmt::Display,
{
    let at = now.with_timezone(&Utc);
    let Some(own) = settings.projects.get(project) else {
        return Pressed::Refused(Reason::NoSettings.words(now));
    };
    let going = state
        .running
        .iter()
        .find(|r| r.project == project)
        .map(|r| (&r.step, r.started))
        .or_else(|| {
            state
                .carrying
                .iter()
                .find(|c| c.project == project)
                .map(|c| (&c.step, c.started))
        });
    if let Some((step, started)) = going {
        let step = if step.is_empty() { "starting" } else { step };
        return Pressed::Refused(format!(
            "A run of this project is going: step {step}, started {}.",
            shown(started, now)
        ));
    }
    if let Some(limit) = state.limit_on(&own.agent, at) {
        return Pressed::Refused(
            Reason::AgentAtLimit {
                agent: own.agent.clone(),
                until: limit.until,
            }
            .words(now),
        );
    }
    let usage = over_usage(settings.app, world.usage.get(&own.agent), at);
    let waiting = at_waiting_limit(project, own, world.waiting_runs);
    if !yes && (usage.is_some() || waiting.is_some()) {
        let reasons: Vec<String> = usage
            .iter()
            .chain(waiting.iter())
            .map(|reason| reason.words(now))
            .collect();
        return Pressed::Ask(format!("{} Run now anyway?", reasons.join(" ")));
    }
    let new = Press {
        project: project.to_string(),
        at,
        over_usage_ok: usage.is_some(),
        over_waiting_ok: waiting.is_some(),
    };
    match state.presses.iter_mut().find(|p| p.project == project) {
        // Pressed again: it keeps its place and gains the newer yes.
        Some(old) => {
            old.over_usage_ok |= new.over_usage_ok;
            old.over_waiting_ok |= new.over_waiting_ok;
        }
        None => state.presses.push(new),
    }
    Pressed::InLine
}

/* ------------------------------------------------------------- the keeper */

struct Held {
    state: LineState,
    /// XSI has looked at the clock since it started.
    looked: bool,
}

/// The line as kept on disk. Every change is written before it counts, so
/// ending XSI at any point loses nothing.
pub struct LineBook {
    file: PathBuf,
    clock: Arc<dyn Clock>,
    held: Mutex<Held>,
}

/// `line.json` in XSI's folder.
pub fn line_file(home: &Path) -> PathBuf {
    home.join("line.json")
}

impl LineBook {
    /// Read the line. Runs it says were going are not anymore, so each waits
    /// to carry on.
    pub fn open(home: &Path, clock: Arc<dyn Clock>) -> Result<LineBook, StoreError> {
        let file = line_file(home);
        let state = read_json::<LineState>(&file)?.unwrap_or_default();
        let book = LineBook {
            file,
            clock,
            held: Mutex::new(Held {
                state,
                looked: false,
            }),
        };
        let now = book.now();
        book.change(|state| {
            for run in std::mem::take(&mut state.running) {
                state.carrying.push(Carrying {
                    project: run.project,
                    run: run.run,
                    agent: run.agent,
                    step: run.step,
                    started: run.started,
                    since: now,
                    until: None,
                    on_request: run.stopped,
                    asked: false,
                    ready_since: None,
                    in_line_seconds: 0,
                    waited_seconds: run.waited_seconds,
                    answer: run.answer,
                });
            }
            state.settle(now);
        })?;
        Ok(book)
    }

    fn now(&self) -> DateTime<Utc> {
        self.clock.now().with_timezone(&Utc)
    }

    fn held(&self) -> MutexGuard<'_, Held> {
        self.held
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Change a copy of the state, write it, and only then keep it.
    fn change_held<R>(
        &self,
        held: &mut Held,
        change: impl FnOnce(&mut LineState) -> R,
    ) -> Result<R, StoreError> {
        let mut next = held.state.clone();
        let result = change(&mut next);
        if next != held.state {
            write_json(&self.file, &next)?;
            held.state = next;
        }
        Ok(result)
    }

    fn change<R>(&self, change: impl FnOnce(&mut LineState) -> R) -> Result<R, StoreError> {
        self.change_held(&mut self.held(), change)
    }

    pub fn state(&self) -> LineState {
        self.held().state.clone()
    }

    /// The once-a-minute look at the clock.
    pub fn look(&self, projects: &BTreeMap<String, ProjectSettings>) -> Result<(), StoreError> {
        let now = self.clock.now();
        let mut held = self.held();
        let at_start = !held.looked;
        self.change_held(&mut held, |state| observe(state, projects, at_start, &now))?;
        held.looked = true;
        Ok(())
    }

    /// Decide, and put what starts among the running before the caller starts
    /// it.
    pub fn next(&self, settings: Settings, world: World) -> Result<Decision, StoreError> {
        let now = self.clock.now();
        self.change(|state| {
            let at = now.with_timezone(&Utc);
            state.settle(at);
            let World {
                usage,
                waiting_runs,
                held_projects,
                window_projects,
            } = world;
            let decision = decide(
                state,
                settings,
                usage,
                waiting_runs,
                held_projects,
                window_projects,
                &now,
            );
            apply(state, &decision, settings, at);
            decision
        })
    }

    /// Run now. `yes` is the person's answer to the question a first press
    /// returned.
    pub fn press_run_now(
        &self,
        project: &str,
        yes: bool,
        settings: Settings,
        world: World,
    ) -> Result<Pressed, StoreError> {
        let now = self.clock.now();
        self.change(|state| press(state, project, yes, settings, world, &now))
    }

    /// Remove a press that has not started. False when there was none.
    pub fn take_back(&self, project: &str) -> Result<bool, StoreError> {
        self.change(|state| {
            let before = state.presses.len();
            state.presses.retain(|p| p.project != project);
            state.presses.len() < before
        })
    }

    /// Pause everything, which empties the line of scheduled turns. Runs
    /// going, or waiting to carry on, are not touched.
    pub fn pause(&self, length: PauseLength) -> Result<(), StoreError> {
        let now = self.now();
        let until = match length {
            PauseLength::Hours(hours) => Some(now + Duration::hours(hours.into())),
            PauseLength::Day => Some(now + Duration::days(1)),
            PauseLength::Week => Some(now + Duration::weeks(1)),
            PauseLength::UntilResumed => None,
        };
        self.change(|state| {
            let since = state
                .pause
                .as_ref()
                .filter(|pause| pause.covers(now))
                .map_or(now, |pause| pause.since);
            state.pause = Some(Pause { since, until });
            for turn in std::mem::take(&mut state.turns) {
                state.skip(&turn.project, Skip::Paused, turn.came_up);
            }
        })
    }

    pub fn resume(&self) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            if let Some(pause) = state.pause.as_mut().filter(|pause| pause.covers(now)) {
                pause.until = Some(now);
            }
        })
    }

    /// An agent said it is at its usage limit.
    pub fn limit_reached(
        &self,
        agent: &str,
        until: Option<DateTime<Utc>>,
        said: &str,
    ) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            state.limits.retain(|limit| limit.agent != agent);
            state.limits.push(AgentLimit {
                agent: agent.to_string(),
                since: now,
                until,
                said: said.to_string(),
                checked: None,
            });
            state.settle(now);
        })
    }

    /// A small check of the agent at its limit is going: the next is due a
    /// few hours from now.
    pub fn limit_checked(&self, agent: &str) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            if let Some(limit) = state.limits.iter_mut().find(|l| l.agent == agent) {
                limit.checked = Some(now);
            }
        })
    }

    /// A check found an agent back before, or without, a known end.
    pub fn limit_over(&self, agent: &str) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            state.limits.retain(|limit| limit.agent != agent);
            state.settle(now);
        })
    }

    /// Write the running step of `project`. Nothing is written when the
    /// running entry already holds that run and step.
    pub fn set_step(&self, project: &str, run: u32, step: &str) -> Result<(), StoreError> {
        let mut held = self.held();
        let unchanged = held
            .state
            .running
            .iter()
            .any(|r| r.project == project && r.run == Some(run) && r.step == step);
        if unchanged {
            return Ok(());
        }
        self.change_held(&mut held, |state| {
            if let Some(running) = state.running.iter_mut().find(|r| r.project == project) {
                running.run = Some(run);
                running.step = step.to_string();
            }
        })
    }

    /// A running run gives up its place: until a time, or with `on_request`
    /// until the person asks (Carry on later).
    pub fn wait_to_carry_on(
        &self,
        project: &str,
        until: Option<DateTime<Utc>>,
        on_request: bool,
    ) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            let Some(i) = state.running.iter().position(|r| r.project == project) else {
                return;
            };
            let run = state.running.remove(i);
            state.carrying.push(Carrying {
                project: run.project,
                run: run.run,
                agent: run.agent,
                step: run.step,
                started: run.started,
                since: now,
                until,
                on_request: on_request || run.stopped,
                asked: false,
                ready_since: None,
                in_line_seconds: 0,
                waited_seconds: run.waited_seconds,
                answer: run.answer,
            });
            state.settle(now);
        })
    }

    /// Stop, or its answer, on a run that still goes. False when none of the
    /// project does: it has stopped, or ended, in the meantime.
    pub fn note_stop(&self, project: &str, answer: Option<StopAnswer>) -> Result<bool, StoreError> {
        self.change(
            |state| match state.running.iter_mut().find(|r| r.project == project) {
                Some(run) => {
                    run.stopped = true;
                    run.answer = answer.or(run.answer);
                    true
                }
                None => false,
            },
        )
    }

    /// The saved answer to Stop was acted on.
    pub fn answer_given(&self, project: &str) -> Result<(), StoreError> {
        self.change(|state| {
            if let Some(carry) = state.carrying.iter_mut().find(|c| c.project == project) {
                carry.answer = None;
            }
        })
    }

    /// Stop on a run that waits: it waits for the person's answer now, and
    /// carries on only when asked. False when no run of the project waits.
    pub fn hold_for_answer(&self, project: &str) -> Result<bool, StoreError> {
        let now = self.now();
        self.change(|state| {
            let found = match state.carrying.iter_mut().find(|c| c.project == project) {
                Some(carry) => {
                    carry.on_request = true;
                    carry.asked = false;
                    true
                }
                None => false,
            };
            state.settle(now);
            found
        })
    }

    /// The person asked a stopped run to go on.
    pub fn carry_on(&self, project: &str) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            if let Some(carry) = state.carrying.iter_mut().find(|c| c.project == project) {
                carry.asked = true;
            }
            state.settle(now);
        })
    }

    /// Forget a removed project: its turns, presses and skipped turns.
    pub fn forget(&self, project: &str) -> Result<(), StoreError> {
        self.change(|state| {
            state.running.retain(|r| r.project != project);
            state.carrying.retain(|c| c.project != project);
            state.presses.retain(|p| p.project != project);
            state.turns.retain(|t| t.project != project);
            state.skipped.retain(|s| s.project != project);
            state.last_run.remove(project);
        })
    }

    /// The project's run is over, however it ended.
    pub fn run_ended(&self, project: &str) -> Result<(), StoreError> {
        let now = self.now();
        self.change(|state| {
            state.running.retain(|r| r.project != project);
            state.carrying.retain(|c| c.project != project);
            state.last_run.insert(project.to_string(), now);
        })
    }
}

#[cfg(test)]
mod tests;
