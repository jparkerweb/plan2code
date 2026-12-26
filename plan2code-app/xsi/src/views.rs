//! What the window shows besides setup: the overview, a run going, the page
//! where a run is judged, the kept runs and the log. Every function reads and
//! changes nothing; `actions` does what the person presses.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use chrono::{DateTime, Local, Utc};
use plan2code_app_lib::agents::find_agent;
use serde_json::{json, Value};

use crate::approve;
use crate::commands::{first_run, Window};
use crate::git;
use crate::line::{self, LineState, Reason, Skipped};
use crate::outside::GOT_OUT_FIRST;
use crate::project_copy::CopyOf;
use crate::rebuild::{commits_gone, load_runs, Place, RunFile};
use crate::run::answers::{Group, JoinedRow, Verdict};
use crate::run::ending::{EndKind, StopAnswer};
use crate::run::idea;
use crate::run::infographic::infographic_file;
use crate::run::record::{step_number, RunRecord, RunSummary, STEP_TOTAL};
use crate::run::retry::WorkClock;
use crate::run::{run_dir, Step};
use crate::run_log::{self, Entry, Figure};
use crate::settings::{load_app, load_projects, AppSettings, ProjectSettings};
use crate::{agent_test, send};

/// The longest piece of a screen sent at once.
const SCREEN_CHUNK: usize = 200_000;
/// The longest diff of one file that is sent.
const DIFF_LIMIT: usize = 400_000;

/* ------------------------------------------------------------- helpers */

fn plural(n: u64, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// A time as the person reads it: the hour today, the day too otherwise.
pub fn when(at: DateTime<Utc>, now: DateTime<Local>) -> String {
    let at = at.with_timezone(&Local);
    let format = if at.date_naive() == now.date_naive() {
        "%-I:%M %p"
    } else {
        "%a %-d %b %-I:%M %p"
    };
    at.format(format).to_string()
}

/// "12 minutes", "1 hour 5 minutes", "40 seconds".
pub fn length(seconds: f64) -> String {
    let seconds = seconds.max(0.0).round() as u64;
    if seconds < 60 {
        return plural(seconds, "second");
    }
    let minutes = (seconds + 30) / 60;
    if minutes < 60 {
        return plural(minutes, "minute");
    }
    let rest = minutes % 60;
    let hours = plural(minutes / 60, "hour");
    if rest == 0 {
        hours
    } else {
        format!("{hours} {}", plural(rest, "minute"))
    }
}

/// The agent's figure in its own unit; a price is named as a list price.
pub fn figure(figure: &Figure) -> String {
    let amount = (figure.amount * 100.0).round() / 100.0;
    let price = if figure.is_list_price {
        " list price (a subscription does not pay this)"
    } else {
        ""
    };
    match figure.unit.as_str() {
        "usd" | "USD" | "$" => format!("${amount:.2}{price}"),
        unit => format!("{amount} {unit}{price}"),
    }
}

fn agent_label(id: &str) -> String {
    find_agent(id).map_or_else(|| id.to_string(), |a| a.label().to_string())
}

fn step_label(word: &str) -> &'static str {
    match word {
        "setup" => "Setting up",
        "idea" => "Picking an idea",
        "pathfinder" => "Pathfinder",
        "plan" => "Plan",
        "marks" => "Checking the choices",
        "document" => "Document",
        "cut" => "Cutting the plan",
        "build" => "Build",
        "checks" => "Checks",
        "finalize" => "Finalize",
        "repair" => "Repair",
        _ => "Starting",
    }
}

/// What a step does, in one short plain line, as the Run going tab says it.
fn step_about(word: &str) -> &'static str {
    match word {
        "setup" => "Cleans the working copy and installs what the project needs.",
        "idea" => "Chooses one improvement that serves your goals.",
        "pathfinder" => "Works out what has to be decided before planning.",
        "plan" => "Writes the plan for the change.",
        "marks" => "Argues against the plan’s choices and marks the doubtful ones.",
        "document" => "Splits the plan into phases an agent can build.",
        "cut" => "Shortens a plan that came out too long.",
        "build" => "Builds the plan, one phase at a time.",
        "checks" => "Runs the project’s tests and checks.",
        "finalize" => "Writes up what changed, for you to judge.",
        _ => "",
    }
}

fn copy_of(window: &Window, name: &str, project: &ProjectSettings) -> Result<CopyOf, String> {
    let app = load_app(&window.home).map_err(|e| e.to_string())?;
    Ok(CopyOf::new(&window.home, &app, name, project))
}

/// A project's settings, or the sentence that it is gone.
pub fn project_of(home: &Path, name: &str) -> Result<ProjectSettings, String> {
    load_projects(home)
        .0
        .remove(name)
        .ok_or_else(|| "That project is not in XSI any more.".to_string())
}

pub fn record_of(home: &Path, name: &str, run: u32) -> Result<RunRecord, String> {
    RunRecord::load(home, name, run)?.ok_or_else(|| format!("There is no run {run}."))
}

fn line_state(window: &Window) -> LineState {
    window
        .scheduler
        .as_ref()
        .map(|s| s.shared.line.state())
        .unwrap_or_default()
}

fn idea_of(record: Option<&RunRecord>) -> String {
    record
        .and_then(|r| r.idea.clone())
        .filter(|i| !i.trim().is_empty())
        .unwrap_or_else(|| "no idea noted".into())
}

/// Every run waiting for the person, by number.
fn waiting_runs(home: &Path, name: &str) -> Vec<u32> {
    approve::waiting_runs(home, name).unwrap_or_default()
}

/// Each waiting run with its idea, in words.
pub fn waiting_names(home: &Path, name: &str) -> Vec<String> {
    waiting_runs(home, name)
        .into_iter()
        .map(|n| {
            let idea = RunRecord::load(home, name, n)
                .ok()
                .flatten()
                .and_then(|r| r.idea);
            match idea {
                Some(idea) => format!("Run {n}: {idea}"),
                None => format!("Run {n}"),
            }
        })
        .collect()
}

fn waiting_counts(
    home: &Path,
    projects: &BTreeMap<String, ProjectSettings>,
) -> BTreeMap<String, u32> {
    projects
        .keys()
        .map(|name| (name.clone(), waiting_runs(home, name).len() as u32))
        .collect()
}

/// The pause for everything, in words, while it covers now.
pub fn pause_words(state: &LineState, now: DateTime<Local>) -> Option<String> {
    let pause = state.pause.as_ref()?;
    if !pause.covers(now.with_timezone(&Utc)) {
        return None;
    }
    Some(match pause.until {
        Some(until) => format!("Paused until {}.", when(until, now)),
        None => "Paused until you turn it back on.".into(),
    })
}

/// The state in one line, for the icon's menu.
pub fn state_line(state: &LineState, now: DateTime<Local>) -> String {
    if let Some(words) = pause_words(state, now) {
        return words;
    }
    match state.running.as_slice() {
        [] if state.carrying.is_empty() => "Nothing is running".into(),
        [] => format!(
            "{} waiting to carry on",
            plural(state.carrying.len() as u64, "run")
        ),
        [one] => format!("Running: {}", one.project),
        many => format!("{} going", plural(many.len() as u64, "run")),
    }
}

/* ------------------------------------------------------------- overview */

fn skipped_line(skipped: &Skipped, now: DateTime<Local>) -> String {
    let first = skipped.first.with_timezone(&Local);
    let since = if (now.date_naive() - first.date_naive()).num_days() < 7 {
        if first.date_naive() == now.date_naive() {
            "today".to_string()
        } else {
            first.format("since %A").to_string()
        }
    } else {
        first.format("since %-d %B").to_string()
    };
    format!(
        "{} skipped {since}: {}.",
        plural(skipped.count.into(), "turn"),
        skipped.why.words()
    )
}

/// What needs the person in one project, the most urgent first.
fn needs_of(
    home: &Path,
    name: &str,
    project: &ProjectSettings,
    state: &LineState,
    needs: &mut Vec<(u8, Value)>,
) {
    let mut add = |rank: u8, kind: &str, run: Option<u32>, words: String| {
        needs.push((
            rank,
            json!({ "kind": kind, "project": name, "run": run, "words": words }),
        ));
    };
    let log = run_log::load(home, name).unwrap_or_default();
    let last = log.entries.iter().max_by_key(|e| e.run);
    if let Some(entry) = last {
        let why = entry.why.clone().unwrap_or_default();
        match entry.ending {
            Some(EndKind::BrokePartway) if why.starts_with(GOT_OUT_FIRST) => {
                add(0, "gotOut", Some(entry.run), format!("{name}: {why}"))
            }
            Some(EndKind::BrokePartway) if why.contains("broke a rule") => add(
                1,
                "ruleBroken",
                Some(entry.run),
                format!("{name}, run {}: {why}", entry.run),
            ),
            Some(EndKind::CouldNotStart) => add(
                4,
                "setupFailed",
                Some(entry.run),
                format!("The last run of {name} could not start: {why}"),
            ),
            _ => {}
        }
    }
    if let Some(agent) = find_agent(&project.agent) {
        let test = agent_test::load_record(&agent_test::tests_file(home), agent.id());
        if let Some(test) = test.filter(|t| !t.passed) {
            add(
                4,
                "agentTest",
                None,
                format!(
                    "{name}: {} did not pass its test. {}",
                    agent.label(),
                    test.reason.unwrap_or_default()
                ),
            );
        }
    }
    for carry in state.carrying.iter().filter(|c| c.project == name) {
        if !carry.on_request || carry.asked {
            continue;
        }
        let record = carry
            .run
            .and_then(|n| RunRecord::load(home, name, n).ok().flatten());
        if record.and_then(|r| r.stop_answer) == Some(StopAnswer::CarryOnLater) {
            add(
                7,
                "carryLater",
                carry.run,
                format!("A stopped run of {name} waits for you to carry it on."),
            );
        } else {
            add(
                2,
                "stoppedAnswer",
                carry.run,
                format!("You stopped a run of {name}: carry on later, wrong idea or not now?"),
            );
        }
    }
    let runs = load_runs(home, name).unwrap_or_default();
    let mut aside = 0u64;
    for (number, run) in &runs {
        if run.stack.place == Place::Aside {
            aside += 1;
        }
        if run.stack.place != Place::OnStack {
            continue;
        }
        if let Some(question) = run.stack.in_main_question.as_ref() {
            if question.answer.is_none() {
                add(
                    3,
                    "askInMain",
                    Some(*number),
                    format!(
                        "Is run {number} of {name} already in {}? It no longer fits there: {}.",
                        project.main_branch,
                        question.files.join(", ")
                    ),
                );
            }
        }
        if !run.stack.approved {
            let record = RunRecord::load(home, name, *number).ok().flatten();
            add(
                5,
                "judge",
                Some(*number),
                format!(
                    "Run {number} of {name} is ready to judge: {}",
                    idea_of(record.as_ref())
                ),
            );
            if record.is_some_and(|r| !r.outside.is_empty()) {
                add(
                    6,
                    "outside",
                    Some(*number),
                    format!("Your own folder of {name} changed during run {number}. Was that you?"),
                );
            }
        }
    }
    if aside > 0 {
        add(
            6,
            "aside",
            None,
            format!(
                "{} of {name} {} set aside.",
                plural(aside, "run"),
                if aside == 1 { "is" } else { "are" }
            ),
        );
    }
}

/// The sentence for `agent` at its usage limit, while the line says it is.
fn limit_words(state: &LineState, agent: &str, now: DateTime<Local>) -> Option<String> {
    state.limits.iter().find(|l| l.agent == agent).map(|limit| {
        let back = limit.until.map_or_else(
            || "it has not said until when".to_string(),
            |until| format!("expected back {}", when(until, now)),
        );
        format!(
            "{} is at its usage limit, {back}. It said: {}",
            agent_label(&limit.agent),
            limit.said.trim()
        )
    })
}

pub fn overview(window: &Window) -> Result<Value, String> {
    let home = &window.home;
    let (projects, _) = load_projects(home);
    let app: AppSettings = load_app(home).unwrap_or_default();
    let state = line_state(window);
    let now = Local::now();
    let waiting = waiting_counts(home, &projects);
    let held = window
        .scheduler
        .as_ref()
        .map(|s| s.window_projects())
        .unwrap_or_default();
    // A Plan2Code loop's mark holds a project back here too.
    let loops = window
        .scheduler
        .as_ref()
        .map(|s| s.loop_held(&projects))
        .unwrap_or_default();
    let decision = line::decide(
        &state,
        line::Settings {
            app: &app,
            projects: &projects,
        },
        &crate::usage::last_known(&window.home, Utc::now()),
        &waiting,
        &loops,
        &held,
        &now,
    );
    let paused = pause_words(&state, now);
    let mut needs = Vec::new();
    let mut rows = Vec::new();
    for (name, project) in &projects {
        needs_of(home, name, project, &state, &mut needs);
        let running = state.running.iter().find(|r| r.project == *name);
        let carrying = state.carrying.iter().find(|c| c.project == *name);
        // Those about to start are ahead of those held back.
        let place = decision
            .start
            .iter()
            .map(|s| &s.project)
            .chain(decision.waiting.iter().map(|(p, _)| p))
            .position(|p| p == name)
            .map(|i| i + 1);
        let why: Vec<String> = decision
            .waiting
            .iter()
            .find(|(p, _)| p == name)
            .map(|(_, reasons)| {
                reasons
                    .iter()
                    .map(|reason| match reason {
                        Reason::AgentAtLimit { agent, until } => Reason::AgentAtLimit {
                            agent: agent_label(agent),
                            until: *until,
                        }
                        .words(&now),
                        other => other.words(&now),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let limit = limit_words(&state, &project.agent, now);
        let word = if running.is_some() {
            "Running"
        } else if carrying.is_some() {
            "Waiting"
        } else if place.is_some() {
            "In line"
        } else if !project.on {
            "Off"
        } else if paused.is_some() {
            "Paused"
        } else {
            "On"
        };
        let progress = running
            .and_then(|r| r.run)
            .or(carrying.and_then(|c| c.run))
            .and_then(|n| RunRecord::load(home, name, n).ok().flatten())
            .map(|record| {
                let current = running
                    .map(|r| r.step.clone())
                    .filter(|s| !s.is_empty())
                    .or_else(|| record.step.map(|s| s.word().to_string()))
                    .unwrap_or_else(|| "setup".into());
                progress(window, name, &record, &current)
            });
        let next = project
            .schedule
            .as_ref()
            .filter(|_| project.on && paused.is_none())
            .and_then(|s| first_run(s, now));
        // Approved and not in main yet: still to be rejected from its page.
        let approved: Vec<u32> = load_runs(home, name)
            .unwrap_or_default()
            .iter()
            .filter(|(_, r)| r.stack.place == Place::OnStack && r.stack.approved)
            .map(|(n, _)| *n)
            .collect();
        rows.push(json!({
            "name": name,
            "approved": approved,
            "on": project.on,
            "state": word,
            "step": running.map(|r| step_label(&r.step)),
            "run": running.and_then(|r| r.run).or(carrying.and_then(|c| c.run)),
            "nextTurn": next,
            "place": place,
            "why": why,
            "press": state.presses.iter().any(|p| p.project == *name),
            "skipped": state.skipped.iter().filter(|s| s.project == *name)
                .map(|s| skipped_line(s, now)).collect::<Vec<_>>(),
            "agentLimit": limit,
            "summaryLine": progress.as_ref().map(|p| p.summary_line.clone()),
            "bar": progress.as_ref().map(|p| p.bar),
        }));
    }
    needs.sort_by_key(|(rank, _)| *rank);
    Ok(json!({
        "pause": paused.map(|words| json!({ "words": words })),
        "needs": needs.into_iter().map(|(_, n)| n).collect::<Vec<_>>(),
        "projects": rows,
    }))
}

/* -------------------------------------------------------- a run going */

fn screen_file(home: &Path, name: &str, run: u32, step: &str) -> PathBuf {
    crate::run::run_dir(home, name, run)
        .join("screens")
        .join(format!("{step}.raw"))
}

fn phase_files(folder: &Path) -> usize {
    std::fs::read_dir(folder).map_or(0, |entries| {
        entries
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| {
                n.strip_prefix("phase-")
                    .and_then(|n| n.strip_suffix(".md"))
                    .is_some_and(|n| n.parse::<u32>().is_ok())
            })
            .count()
    })
}

/// Where a run stands, for the summary line, the bar and the Overview row.
struct Progress {
    step_number: Option<u32>,
    phases_done: usize,
    phase_total: usize,
    bar: f64,
    summary_line: String,
}

/// The run's numbers while `current` is its step: "Step 6 of 8 · Build,
/// phase 3 of 4" and a bar that never drops below its highest saved value.
fn progress(window: &Window, name: &str, record: &RunRecord, current: &str) -> Progress {
    let files = record
        .feature
        .as_deref()
        .and_then(|feature| {
            let copy = copy_of(window, name, &record.settings).ok()?;
            Some(phase_files(&copy.path().join("specs").join(feature)))
        })
        .unwrap_or(0);
    let phases_done = record.build.phases.len();
    let phase_total = files
        .max(record.build.planned.len())
        .max(record.build.phases.len());
    let bar = record.bar_high.max(record.bar_value(current, phase_total));
    let number = step_number(current);
    let label = step_label(current);
    let summary_line = match number {
        Some(n) if current == "build" && phase_total > 0 => format!(
            "Step {n} of {STEP_TOTAL} · {label}, phase {} of {phase_total}",
            (phases_done + 1).min(phase_total)
        ),
        Some(n) => format!("Step {n} of {STEP_TOTAL} · {label}"),
        None => label.to_string(),
    };
    Progress {
        step_number: number,
        phases_done,
        phase_total,
        bar,
        summary_line,
    }
}

/// The steps the tab lists, in order: `setup` has no [`Step`] of its own.
const LISTED: [(&str, Option<Step>); 10] = [
    ("setup", None),
    ("idea", Some(Step::Idea)),
    ("pathfinder", Some(Step::Pathfinder)),
    ("plan", Some(Step::Plan)),
    ("marks", Some(Step::Marks)),
    ("document", Some(Step::Document)),
    ("cut", Some(Step::Cut)),
    ("build", Some(Step::Build)),
    ("checks", Some(Step::Checks)),
    ("finalize", Some(Step::Finalize)),
];

/// The first sentence of `text`, for one plain line.
fn first_sentence(text: &str) -> String {
    let text = text.trim();
    match text.find(". ") {
        Some(at) => text[..=at].to_string(),
        None => text.to_string(),
    }
}

/// The step rows of a run's view. `shown` says whether Marks or Cut shows,
/// `state_of` gives each row's state and its `why` line, `at` is the time an
/// open try counts up to.
fn step_rows(
    window: &Window,
    record: &RunRecord,
    current: &str,
    shown: impl Fn(&str, Step) -> bool,
    state_of: impl Fn(&str, Option<Step>) -> (&'static str, Option<String>),
    at: DateTime<Utc>,
) -> Vec<Value> {
    let home = &window.home;
    let name = record.project.as_str();
    LISTED
        .into_iter()
        // The two that only happen now and then show once they did.
        .filter(|(word, step)| match step {
            Some(s @ (Step::Marks | Step::Cut)) => shown(word, *s),
            _ => true,
        })
        .map(|(word, step)| {
            let (state, why) = state_of(word, step);
            let (secs, tries) = match step {
                Some(step) => (record.step_secs(step, at), record.tries_of(step)),
                // Setting up runs from the run's start to its first step.
                None => {
                    let until = record
                        .steps
                        .first()
                        .and_then(|t| t.started)
                        .or_else(|| (current == "setup").then_some(at));
                    let secs = record.started.zip(until).map_or(0.0, |(from, to)| {
                        (to - from).num_milliseconds() as f64 / 1000.0
                    });
                    (secs.max(0.0), 1)
                }
            };
            json!({
                "word": word,
                "label": step_label(word),
                "state": state,
                "hasScreen": screen_file(home, name, record.number, word).is_file(),
                "secs": secs.round() as u64,
                "tries": tries,
                "about": step_about(word),
                "numbered": step_number(word).is_some(),
                "why": why,
            })
        })
        .collect()
}

pub fn run_view(window: &Window, name: &str) -> Result<Value, String> {
    let home = &window.home;
    let state = line_state(window);
    let running = state.running.iter().find(|r| r.project == name);
    let carrying = state.carrying.iter().find(|c| c.project == name);
    let Some(number) = running
        .map(|r| r.run)
        .or_else(|| carrying.map(|c| c.run))
        .flatten()
    else {
        return ended_view(window, name);
    };
    let record = record_of(home, name, number)?;
    let run_dir = record.dir(home);
    let current = running
        .map(|r| r.step.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| record.step.map(|s| s.word().to_string()))
        .unwrap_or_else(|| "idea".into());
    let now = Local::now();
    let (waiting, words) = match carrying {
        None => (None, None),
        Some(carry) if carry.on_request && !carry.asked => {
            if record.stop_answer == Some(StopAnswer::CarryOnLater) {
                (
                    Some("later"),
                    Some("Stopped: it carries on when you ask.".to_string()),
                )
            } else {
                (Some("answer"), Some("You stopped this run.".to_string()))
            }
        }
        Some(carry) => (
            Some("other"),
            Some(match carry.until {
                Some(until) if until > Utc::now() => {
                    format!("It carries on at {}.", when(until, now))
                }
                _ => "It waits to carry on.".to_string(),
            }),
        ),
    };
    let held = match (running, carrying) {
        (Some(run), _) if run.stopped => Some(json!({
            "kind": "stopped",
            "words": "You stopped this run.",
            "canDo": run.answer.is_none().then_some("answer"),
        })),
        (_, Some(carry)) => Some(match waiting {
            Some("later") => json!({ "kind": "stopped", "words": words, "canDo": "carryOn" }),
            Some("answer") => json!({ "kind": "stopped", "words": words, "canDo": "answer" }),
            _ => match limit_words(&state, &carry.agent, now) {
                Some(limit) => json!({ "kind": "limit", "words": limit, "canDo": null }),
                None => json!({ "kind": "waiting", "words": words, "canDo": null }),
            },
        }),
        _ => None,
    };
    let is_held = held.is_some();
    let steps = step_rows(
        window,
        &record,
        &current,
        |word, step| record.done.contains(&step) || current == word,
        |word, step| {
            let state = if current == word {
                if is_held {
                    "paused"
                } else {
                    "current"
                }
            } else if step.is_none_or(|s| record.done.contains(&s)) {
                "done"
            } else {
                "todo"
            };
            (state, None)
        },
        Utc::now(),
    );
    let progress = progress(window, name, &record, &current);
    Ok(json!({
        "project": name,
        "run": number,
        "idea": record.idea,
        "goal": record.goal,
        "steps": steps,
        "usedSecs": WorkClock::load(&run_dir).counted_secs.max(record.worked_secs),
        "limitSecs": u64::from(record.settings.limits.hours) * 3600,
        "stepNumber": progress.step_number,
        "stepTotal": STEP_TOTAL,
        "phasesDone": progress.phases_done,
        "phaseTotal": progress.phase_total,
        "bar": progress.bar,
        "summaryLine": progress.summary_line,
        "held": held,
        "ended": null,
    }))
}

/// The newest run of the project that has ended, when there is one.
fn last_ended(home: &Path, name: &str) -> Option<RunRecord> {
    let mut numbers: Vec<u32> = std::fs::read_dir(crate::rebuild::runs_folder(home, name))
        .ok()?
        .flatten()
        .filter_map(|e| e.file_name().to_string_lossy().parse::<u32>().ok())
        .collect();
    numbers.sort_unstable_by(|a, b| b.cmp(a));
    numbers.into_iter().find_map(|n| {
        RunRecord::load(home, name, n)
            .ok()
            .flatten()
            .filter(|r| r.ending.is_some())
    })
}

/// The Run going view of the last run that ended, kept until the next run
/// starts; `null` when the project never had a run.
fn ended_view(window: &Window, name: &str) -> Result<Value, String> {
    let home = &window.home;
    let Some(record) = last_ended(home, name) else {
        return Ok(Value::Null);
    };
    let Some(ending) = record.ending.clone() else {
        return Ok(Value::Null);
    };
    let kind = ending.kind;
    let end_word = ending.step.map_or("setup", Step::word);
    let broke = matches!(
        kind,
        EndKind::CouldNotStart | EndKind::BrokePartway | EndKind::CutOff
    );
    let quiet = matches!(
        kind,
        EndKind::StoppedByYou | EndKind::NothingWorthDoing | EndKind::TooBig
    );
    let waits_to_be_judged = || {
        load_runs(home, name)
            .ok()
            .and_then(|runs| runs.get(&record.number).cloned())
            .is_some_and(|run| run.stack.place == Place::OnStack && !run.stack.approved)
    };
    let button = match kind {
        EndKind::Finished if waits_to_be_judged() => Some("judge"),
        _ if broke => Some("why"),
        _ => None,
    };
    let reason = ending.reason.trim();
    let words = if reason.is_empty() {
        kind.words().to_string()
    } else {
        format!("{}: {reason}", kind.words())
    };
    let setup_done = record.step.is_some() || !record.done.is_empty();
    let is_done = |step: Option<Step>| step.map_or(setup_done, |s| record.done.contains(&s));
    let steps = step_rows(
        window,
        &record,
        end_word,
        |word, step| record.done.contains(&step) || (kind != EndKind::Finished && end_word == word),
        |word, step| {
            // The step a broken run ended at is marked, with why; every step
            // not finished, the later ones among them, was not reached.
            if broke && word == end_word {
                let why = Some(first_sentence(reason)).filter(|w| !w.is_empty());
                return ("broke", why);
            }
            (if is_done(step) { "done" } else { "notReached" }, None)
        },
        record.ended.unwrap_or_else(Utc::now),
    );
    let mut progress = progress(window, name, &record, end_word);
    if kind == EndKind::Finished {
        progress.bar = 1.0;
    }
    let run_dir = record.dir(home);
    Ok(json!({
        "project": name,
        "run": record.number,
        "idea": record.idea,
        "goal": record.goal,
        "steps": steps,
        "usedSecs": WorkClock::load(&run_dir).counted_secs.max(record.worked_secs),
        "limitSecs": u64::from(record.settings.limits.hours) * 3600,
        "stepNumber": progress.step_number,
        "stepTotal": STEP_TOTAL,
        "phasesDone": progress.phases_done,
        "phaseTotal": progress.phase_total,
        "bar": progress.bar,
        "summaryLine": progress.summary_line,
        "held": null,
        "ended": {
            "kind": kind,
            "words": words,
            "button": button,
            "quiet": quiet,
        },
    }))
}

/// A step's saved screen from byte `from` on; live while the step goes.
pub fn screen(
    window: &Window,
    name: &str,
    run: u32,
    step: &str,
    from: u64,
) -> Result<Value, String> {
    use std::io::{Read, Seek, SeekFrom};
    if step.is_empty() || !step.bytes().all(|b| b.is_ascii_lowercase() || b == b'-') {
        return Err("There is no such screen.".into());
    }
    project_of(&window.home, name)?;
    let mut bytes = Vec::new();
    let mut next = from;
    if let Ok(mut file) = std::fs::File::open(screen_file(&window.home, name, run, step)) {
        let length = file.metadata().map_err(|e| e.to_string())?.len();
        // A very long screen starts near its end.
        let start = if from == 0 {
            length.saturating_sub(SCREEN_CHUNK as u64 * 5)
        } else {
            from.min(length)
        };
        file.seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        file.take(SCREEN_CHUNK as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        next = start + bytes.len() as u64;
    }
    let live = line_state(window)
        .running
        .iter()
        .any(|r| r.project == name && r.run == Some(run) && r.step == step);
    Ok(json!({ "bytes": bytes, "next": next, "live": live }))
}

/* ------------------------------------------------------------- judging */

fn choice(joined: &JoinedRow) -> Value {
    let group = match joined.group {
        Group::OverruledStrong => "overruled",
        Group::NotChallenged => "notChallenged",
        Group::Marked => "marked",
        Group::Choice => "choice",
        Group::Routine => "routine",
    };
    let challenge = joined.challenge.as_ref().and_then(|c| {
        let answer = c.answer.as_ref()?;
        Some(json!({
            "strength": answer.strength.word(),
            "argument": answer.argument,
            "better": answer.better,
            "decision": c.decision.as_ref().map(|d| match d.outcome {
                Verdict::Kept => "kept",
                Verdict::Changed => "changed",
            }),
            "reason": c.decision.as_ref().map(|d| d.why.clone()),
        }))
    });
    json!({
        "group": group,
        "step": joined.row.step,
        "question": joined.row.question,
        "answer": joined.row.answer,
        "why": joined.row.why,
        "mark": (!joined.mark.is_empty()).then(|| joined.mark.clone()),
        "challenge": challenge,
    })
}

/// Where the run stands, in words; `true` while it waits for the person.
fn standing(run: &RunFile, record: &RunRecord) -> (bool, String) {
    let stack = &run.stack;
    match stack.place {
        Place::OnStack if stack.approved => (
            false,
            format!("Approved onto {}.", stack.approved_branches.join(", ")),
        ),
        Place::OnStack => (true, "Waiting for you.".into()),
        Place::InMain => (false, "It is in main.".into()),
        Place::Aside => (
            false,
            format!(
                "Set aside: {}",
                stack.aside_reason.clone().unwrap_or_default()
            ),
        ),
        Place::Rejected => (
            false,
            format!(
                "Rejected: {}.",
                stack
                    .rejected
                    .as_ref()
                    .map_or("no reason given", |r| r.reason.words())
            ),
        ),
        _ => (
            false,
            record.ending.as_ref().map_or_else(
                || "The run is not over.".into(),
                |e| format!("{}: {}", e.kind.words(), e.reason),
            ),
        ),
    }
}

/// Time of the agent's and XSI's work and what the agent says it used.
fn footer(entry: Option<&Entry>, record: &RunRecord) -> String {
    let work = entry.map_or(record.worked_secs, Entry::work_secs);
    let mut line = format!("{} of work", length(work));
    match entry.and_then(Entry::total_figure) {
        Some(total) => line.push_str(&format!(", {}", figure(&total))),
        None => line.push_str(", no usage figure from the agent for the whole run"),
    }
    line.push('.');
    line
}

/// The short flag for doubts: `null` when there are none. Routine choices
/// never raise it.
fn flag(choices: usize, warnings: usize, unsure: usize) -> Value {
    if choices + warnings + unsure == 0 {
        return Value::Null;
    }
    let mut parts = Vec::new();
    if choices > 0 {
        parts.push(format!("{} to check", plural(choices as u64, "choice")));
    }
    if warnings > 0 {
        parts.push(plural(warnings as u64, "warning"));
    }
    if unsure > 0 {
        parts.push(format!(
            "{} the agent was not sure about",
            plural(unsure as u64, "thing")
        ));
    }
    json!({
        "choices": choices,
        "warnings": warnings,
        "unsure": unsure,
        "words": parts.join(", "),
    })
}

/// "Built on runs 12 and 13, which also wait. Try it includes them."
fn built_on_view(runs: &[u32]) -> Value {
    let listed = match runs {
        [] => return Value::Null,
        [one] => format!("run {one}"),
        [first @ .., last] => format!(
            "runs {} and {last}",
            first
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        ),
    };
    let (also, them) = if runs.len() == 1 {
        ("waits", "it")
    } else {
        ("wait", "them")
    };
    json!({
        "runs": runs,
        "words": format!("Built on {listed}, which also {also}. Try it includes {them}."),
    })
}

/// The path with `/` for `\`, as git writes it.
fn slashed(path: &str) -> String {
    path.replace('\\', "/")
}

/// XSI's own split of the changed files, by kind of file.
fn split_by_kind(files: &[String]) -> Vec<Value> {
    const DOCS: [&str; 4] = ["md", "mdx", "rst", "txt"];
    let mut tests = Vec::new();
    let mut docs = Vec::new();
    let mut code = Vec::new();
    let mut rest = Vec::new();
    for file in files {
        let parts: Vec<&str> = file.split('/').collect();
        let leaf = parts.last().copied().unwrap_or_default();
        let lower = leaf.to_lowercase();
        let ext = leaf
            .rsplit_once('.')
            .filter(|(stem, _)| !stem.is_empty())
            .map(|(_, ext)| ext.to_lowercase());
        let in_tests = parts[..parts.len().saturating_sub(1)].iter().any(|p| {
            matches!(
                p.to_lowercase().as_str(),
                "test" | "tests" | "__tests__" | "spec"
            )
        }) || lower.contains(".test.")
            || lower.contains(".spec.")
            || lower.starts_with("test_")
            || lower.starts_with("test-");
        let is_doc = (parts.first() == Some(&"docs") && parts.len() > 1)
            || ext.as_deref().is_some_and(|e| DOCS.contains(&e));
        if in_tests {
            tests.push(file.clone());
        } else if is_doc {
            docs.push(file.clone());
        } else if ext.is_some() {
            code.push(file.clone());
        } else {
            rest.push(file.clone());
        }
    }
    [
        ("Tests", "Tests the run changed.", tests),
        ("Docs", "Documents the run changed.", docs),
        ("Code", "Code the run changed.", code),
        ("The rest", "Other files the run changed.", rest),
    ]
    .into_iter()
    .filter(|(_, _, files)| !files.is_empty())
    .map(|(name, line, files)| json!({ "name": name, "line": line, "files": files }))
    .collect()
}

/// The run's changed files in groups, checked against the real list. The
/// second part says whose groups they are: `"run"` or `"xsi"`.
fn grouped(
    window: &Window,
    name: &str,
    number: u32,
    summary: Option<&RunSummary>,
) -> (Vec<Value>, &'static str) {
    let real: Vec<String> = match range(window, name, number).and_then(|(folder, base, head)| {
        git::git(
            &folder,
            &["diff", "--name-only", "-z", "--no-renames", &base, &head],
        )
        .map(|out| git::split_z(&out.stdout))
        .map_err(|e| e.to_string())
    }) {
        Ok(files) => files.iter().map(|f| slashed(f)).collect(),
        Err(_) => return (Vec::new(), "xsi"),
    };
    let mut placed: BTreeSet<String> = BTreeSet::new();
    let mut groups = Vec::new();
    for group in summary.map(|s| s.groups.as_slice()).unwrap_or_default() {
        let files: Vec<String> = group
            .files
            .iter()
            .map(|f| slashed(f.trim()))
            .filter(|f| real.contains(f) && placed.insert(f.clone()))
            .collect();
        if !files.is_empty() {
            groups.push(json!({ "name": group.name, "line": group.line, "files": files }));
        }
    }
    if groups.is_empty() {
        return (split_by_kind(&real), "xsi");
    }
    let left: Vec<&String> = real.iter().filter(|f| !placed.contains(*f)).collect();
    if !left.is_empty() {
        groups.push(json!({
            "name": "Other files",
            "line": "Files the run changed without placing them in a group.",
            "files": left,
        }));
    }
    (groups, "run")
}

/// The page the run's agent drew of its idea, for the locked frame.
pub fn infographic(window: &Window, name: &str, run: u32) -> Result<String, String> {
    project_of(&window.home, name)?;
    std::fs::read_to_string(infographic_file(&run_dir(&window.home, name, run)))
        .map_err(|_| format!("The infographic of run {run} could not be read."))
}

pub fn judge(window: &Window, name: &str, number: u32) -> Result<Value, String> {
    let home = &window.home;
    let project = project_of(home, name)?;
    let record = record_of(home, name, number)?;
    let mut runs = load_runs(home, name)?;
    let run = runs.remove(&number).unwrap_or_default();
    let (waiting, status) = standing(&run, &record);
    let rows: Vec<JoinedRow> = std::fs::read_to_string(record.dir(home).join("answers.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<JoinedRow>>(&text).ok())
        .unwrap_or_default();
    let choices: Vec<Value> = rows.iter().map(choice).collect();
    let to_check = rows.iter().filter(|r| r.group != Group::Routine).count();
    let mut notes = Vec::new();
    notes.extend(record.main_note.clone());
    if !record.marks_checked || record.marks_check_failed {
        notes.push("The list of choices was not checked for missed marks.".to_string());
    }
    let has_infographic = infographic_file(&record.dir(home)).is_file();
    if let Some(drawing) = record.infographic.as_ref().filter(|_| !has_infographic) {
        notes.push(if drawing.why.is_empty() {
            "This run's infographic is not in its folder anymore.".to_string()
        } else {
            format!("No infographic was drawn for this run: {}", drawing.why)
        });
    }
    if let Some(summary) = record.summary.as_ref().filter(|s| s.breaks) {
        notes.push(format!(
            "It may break something for people who use the project: {}",
            summary.breaks_how
        ));
    }
    let mut still = Vec::new();
    if !project.version_files.is_empty() {
        still.push("The new version number, in the version files.".to_string());
    }
    if project.changelog != crate::settings::ChangelogChoice::LeaveAlone {
        still.push("A changelog entry.".to_string());
    }
    still.extend(
        record
            .needs_version
            .iter()
            .map(|n| format!("The version number in {}: {} ({})", n.file, n.place, n.what)),
    );
    let dropped: Vec<String> = run
        .stack
        .dropped
        .iter()
        .map(|f| format!("{}: dropped {} ({})", f.file, f.dropped, f.why))
        .collect();
    let log = run_log::load(home, name)?;
    // An approved run stays listed until it is in main: a later run may need
    // it on the new branch too.
    let others: Vec<Value> = load_runs(home, name)
        .unwrap_or_default()
        .into_iter()
        .filter(|(n, r)| *n != number && r.stack.place == Place::OnStack)
        .map(|(n, r)| {
            let other = RunRecord::load(home, name, n).ok().flatten();
            json!({ "run": n, "idea": idea_of(other.as_ref()), "approved": r.stack.approved })
        })
        .collect();
    let all = load_runs(home, name).unwrap_or_default();
    let waits = crate::try_copy::waits;
    let built_on = crate::try_copy::waiting_below(&all, number);
    let other_waiting: Vec<u32> = all
        .iter()
        .filter(|(n, r)| **n != number && waits(r))
        .map(|(n, _)| *n)
        .collect();
    let next_run = other_waiting
        .iter()
        .copied()
        .find(|n| *n > number)
        .or_else(|| other_waiting.first().copied());
    let (groups, groups_by) = grouped(window, name, number, record.summary.as_ref());
    let account_missing = record
        .summary
        .as_ref()
        .is_none_or(|s| s.different.trim().is_empty() && s.where_to_look.trim().is_empty());
    Ok(json!({
        "project": name,
        "run": number,
        "idea": record.idea,
        "goal": record.goal,
        "infographic": has_infographic,
        "summary": record.summary.as_ref().map(|s| s.summary.clone()).filter(|s| !s.trim().is_empty()),
        "account": {
            "different": record.summary.as_ref().map(|s| s.different.clone()).unwrap_or_default(),
            "whereToLook": record.summary.as_ref().map(|s| s.where_to_look.clone()).unwrap_or_default(),
            "missing": account_missing,
        },
        "groups": groups,
        "groupsBy": groups_by,
        "flag": flag(
            to_check,
            record.build.warnings.len() + run.stack.dropped.len(),
            run.stack.unsure.len(),
        ),
        "builtOn": built_on_view(&built_on),
        "tryCopy": try_copy_view(home, name, number),
        "waitingCount": other_waiting.len(),
        "nextRun": next_run,
        "ending": record.ending.as_ref().map(|e| format!("{}: {}", e.kind.words(), e.reason)),
        "waiting": waiting,
        // Also once it is approved, until it is in main.
        "canReject": run.stack.place == Place::OnStack,
        "status": status,
        "changedSinceBuilt": run.stack.changed_since_built,
        "dropped": dropped,
        "unsure": run.stack.unsure,
        "warnings": record.build.warnings.iter()
            .map(|w| json!({ "phase": w.phase, "text": w.text })).collect::<Vec<_>>(),
        "choices": choices,
        "notes": notes,
        "outside": record.outside,
        "stillToAdd": still,
        "footer": footer(log.entries.iter().find(|e| e.run == number), &record),
        "otherRuns": others,
    }))
}

/// What the person is told of a run whose commits are gone; `on_stack` adds
/// that it can still be rejected.
pub fn commits_gone_words(on_stack: bool) -> String {
    let reject = if on_stack {
        " You can still reject the run."
    } else {
        ""
    };
    format!(
        "This run's commits are no longer in the repository (was it cloned again?), so its changes cannot be shown.{reject}"
    )
}

/// The judge view's `tryCopy`: `null` with no copy, else its record and the
/// seconds since it was started.
pub fn try_copy_view(home: &Path, name: &str, run: u32) -> Value {
    match crate::try_copy::load(home, name, run) {
        Ok(Some(record)) => json!({
            "path": record.path.display().to_string(),
            "head": record.head,
            "state": record.state,
            "setupCommand": record.setup_command,
            "includes": record.includes,
            "started": record.started,
            "secs": (Utc::now() - record.started).num_seconds().max(0),
        }),
        _ => Value::Null,
    }
}

/// The run's commits to compare: where it stands on the branch.
fn range(window: &Window, name: &str, number: u32) -> Result<(PathBuf, String, String), String> {
    let project = project_of(&window.home, name)?;
    let run = load_runs(&window.home, name)?
        .remove(&number)
        .ok_or_else(|| format!("There is no run {number}."))?;
    if run.stack.base.is_empty() || run.stack.head.is_empty() {
        return Err("This run left no finished change to show.".into());
    }
    if commits_gone(&project.folder, &run.stack)? {
        return Err(commits_gone_words(run.stack.place == Place::OnStack));
    }
    Ok((project.folder, run.stack.base, run.stack.head))
}

pub fn changes(window: &Window, name: &str, number: u32) -> Result<Value, String> {
    let (folder, base, head) = range(window, name, number)?;
    let diff = |what: &str| {
        git::git(
            &folder,
            &[
                "diff",
                what,
                "-z",
                "--no-renames",
                "--no-ext-diff",
                &base,
                &head,
            ],
        )
        .map(|out| git::split_z(&out.stdout))
        .map_err(|e| e.to_string())
    };
    let mut kinds = BTreeMap::new();
    for pair in diff("--name-status")?.chunks(2) {
        if let [status, path] = pair {
            let word = match status.chars().next() {
                Some('A') => "added",
                Some('D') => "deleted",
                _ => "modified",
            };
            kinds.insert(path.clone(), word);
        }
    }
    let files: Vec<Value> = diff("--numstat")?
        .iter()
        .filter_map(|line| {
            let mut parts = line.splitn(3, '\t');
            let (added, removed, path) = (parts.next()?, parts.next()?, parts.next()?);
            Some(json!({
                "path": path,
                "status": kinds.get(path).copied().unwrap_or("modified"),
                "added": added.parse::<u64>().unwrap_or(0),
                "removed": removed.parse::<u64>().unwrap_or(0),
            }))
        })
        .collect();
    Ok(Value::Array(files))
}

pub fn file_diff(window: &Window, name: &str, number: u32, path: &str) -> Result<String, String> {
    let (folder, base, head) = range(window, name, number)?;
    let out = git::git(
        &folder,
        &[
            "--literal-pathspecs",
            "diff",
            "--no-color",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            &base,
            &head,
            "--",
            path,
        ],
    )
    .map_err(|e| e.to_string())?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    if text.len() > DIFF_LIMIT {
        let mut end = DIFF_LIMIT;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push_str("\n\\ No more lines shown: this change is too large to show in full.\n");
    }
    Ok(text)
}

/* ----------------------------------------------------------- kept runs */

/// The bytes of every file under `folder`; links are not followed.
pub fn folder_size(folder: &Path) -> u64 {
    std::fs::read_dir(folder).map_or(0, |entries| {
        entries
            .flatten()
            .map(|entry| match entry.file_type() {
                Ok(kind) if kind.is_dir() => folder_size(&entry.path()),
                Ok(kind) if kind.is_file() => entry.metadata().map_or(0, |m| m.len()),
                _ => 0,
            })
            .sum()
    })
}

/// The set-aside, rejected and failed runs, newest first.
pub fn kept(window: &Window, name: &str) -> Result<Vec<Value>, String> {
    let home = &window.home;
    let state = line_state(window);
    let mut runs = load_runs(home, name)?;
    let numbers: BTreeSet<u32> = std::fs::read_dir(crate::rebuild::runs_folder(home, name))
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| e.file_name().to_string_lossy().parse().ok())
                .collect()
        })
        .unwrap_or_default();
    let mut out = Vec::new();
    for number in numbers.into_iter().rev() {
        let run = runs.remove(&number).unwrap_or_default();
        let Some(record) = RunRecord::load(home, name, number)? else {
            continue;
        };
        let going = state
            .running
            .iter()
            .any(|r| r.run == Some(number) && r.project == name)
            || state
                .carrying
                .iter()
                .any(|c| c.run == Some(number) && c.project == name);
        let ended = record.ending.as_ref();
        let (kind, reason) = match run.stack.place {
            Place::Aside => (
                "Set aside",
                run.stack.aside_reason.clone().unwrap_or_default(),
            ),
            Place::Rejected => (
                "Rejected",
                run.stack
                    .rejected
                    .as_ref()
                    .map_or("No reason given", |r| r.reason.words())
                    .to_string(),
            ),
            Place::Failed => (
                "Failed",
                ended.map_or_else(String::new, |e| format!("{}: {}", e.kind.words(), e.reason)),
            ),
            Place::Building => match ended {
                Some(e) if e.kind != EndKind::Finished => {
                    ("Failed", format!("{}: {}", e.kind.words(), e.reason))
                }
                _ => continue,
            },
            _ => continue,
        };
        if going {
            continue;
        }
        let dir = record.dir(home);
        out.push(json!({
            "run": number,
            "kind": kind,
            "reason": reason,
            "idea": record.idea,
            "size": folder_size(&dir),
            "canTryAgain": kind == "Set aside",
            "canPutBack": kind == "Rejected",
            "hasSpec": record.feature.as_deref().is_some_and(|f| dir.join("specs").join(f).is_dir()),
        }));
    }
    Ok(out)
}

/* ------------------------------------------------------------- the log */

fn entry_view(entry: &Entry, now: DateTime<Local>) -> Value {
    let steps: Vec<Value> = entry
        .steps
        .iter()
        .map(|s| {
            json!({
                "step": step_label(&s.step),
                "time": length(s.agent_secs + s.check_secs),
                "figure": s.figure.as_ref().map(figure),
            })
        })
        .collect();
    let changes: Vec<String> = entry
        .changes
        .iter()
        .map(|c| {
            let why = c
                .why
                .as_deref()
                .map(|w| format!(": {w}"))
                .unwrap_or_default();
            format!("{} {}{why}", c.kind.words(), when(c.at, now))
        })
        .collect();
    json!({
        "run": entry.run,
        "idea": entry.idea,
        "goal": entry.goal,
        "ending": entry.ending.map_or("Not finished", EndKind::words),
        "why": entry.why,
        "summary": entry.summary,
        "oneLine": entry.one_line,
        "when": entry.started.map(|at| when(at, now)),
        "length": entry.length_secs.map(length),
        "checkThis": entry.check_this,
        "warnings": entry.warnings,
        "mainNote": entry.main_note,
        "changes": changes,
        "steps": steps,
        "total": entry.total_figure().map(|f| figure(&f)),
    })
}

/// What runs here usually take, once three finished runs say.
pub fn usual_words(home: &Path, name: &str) -> Result<Option<String>, String> {
    Ok(run_log::usual(home, name)?.map(|usual| {
        let used = usual
            .figure
            .as_ref()
            .map(|f| format!(", {}", figure(f)))
            .unwrap_or_default();
        format!(
            "A run here usually takes {}{used} (the middle of the last {} finished runs).",
            length(usual.work_secs),
            usual.runs
        )
    }))
}

pub fn log_view(window: &Window, name: &str) -> Result<Value, String> {
    let home = &window.home;
    let log = run_log::load(home, name)?;
    let now = Local::now();
    let mut entries: Vec<&Entry> = log.entries.iter().collect();
    entries.sort_by_key(|e| std::cmp::Reverse(e.run));
    let leftovers = idea::load_leftovers(home, name)?.leftovers;
    Ok(json!({
        "usual": usual_words(home, name)?,
        "entries": entries.iter().map(|e| entry_view(e, now)).collect::<Vec<_>>(),
        "leftovers": leftovers,
        "deleteWarning": run_log::DELETE_WARNING,
    }))
}

/* ------------------------------------------------------------ settings */

pub fn app_settings(window: &Window) -> Result<Value, String> {
    let app = load_app(&window.home).map_err(|e| e.to_string())?;
    Ok(json!({
        "runsAtOnce": app.places(),
        "usageRule": app.usage_rule,
        "usagePercent": app.usage_percent,
        "copiesFolder": app.copies_folder(&window.home).display().to_string(),
        "startAtSignIn": app.start_at_sign_in,
        "runGoing": !line_state(window).running.is_empty(),
    }))
}

/// Whether the branch Approve made can be pushed, and a pull request opened.
pub fn sending(project: &ProjectSettings) -> (bool, bool) {
    let remotes = git::text(&project.folder, &["remote"]).unwrap_or_default();
    (
        !remotes.trim().is_empty(),
        send::can_open_pull_request(
            &project.folder,
            &project.main_branch,
            &send::Tools::default(),
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lengths_and_figures_read_plainly() {
        assert_eq!(length(1.0), "1 second");
        assert_eq!(length(720.0), "12 minutes");
        assert_eq!(length(3900.0), "1 hour 5 minutes");
        assert_eq!(length(7200.0), "2 hours");
        let price = Figure {
            amount: 3.2,
            unit: "usd".into(),
            is_list_price: true,
        };
        assert_eq!(
            figure(&price),
            "$3.20 list price (a subscription does not pay this)"
        );
        let tokens = Figure {
            amount: 1200.0,
            unit: "tokens".into(),
            is_list_price: false,
        };
        assert_eq!(figure(&tokens), "1200 tokens");
    }
}
