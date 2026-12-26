use chrono::{Local, NaiveDate, NaiveTime, Weekday};

use super::*;
use crate::clock::FakeClock;
use crate::schedule::test_zone::Zone;
use crate::schedule::Schedule;
use crate::store::tests::temp_dir;
use crate::usage::Window;

fn local(day: u32, hour: u32, minute: u32) -> DateTime<Local> {
    NaiveDate::from_ymd_opt(2026, 12, day)
        .unwrap()
        .and_hms_opt(hour, minute, 0)
        .unwrap()
        .and_local_timezone(Local)
        .earliest()
        .unwrap()
}

fn daily(hour: u32, minute: u32) -> Schedule {
    use Weekday::*;
    Schedule::SetTimes {
        days: vec![Mon, Tue, Wed, Thu, Fri, Sat, Sun],
        times: vec![NaiveTime::from_hms_opt(hour, minute, 0).unwrap()],
    }
}

/// Everything around the line, with a made-up clock.
struct Rig {
    home: PathBuf,
    clock: Arc<FakeClock>,
    app: AppSettings,
    projects: BTreeMap<String, ProjectSettings>,
    usage: BTreeMap<String, Usage>,
    waiting_runs: BTreeMap<String, u32>,
    held: BTreeSet<String>,
    window: BTreeSet<String>,
    book: LineBook,
}

impl Rig {
    /// Projects that each have a turn daily at 09:00, on agents named after
    /// them, looked at once at 08:59.
    fn new(tag: &str, names: &[&str]) -> Rig {
        let home = temp_dir(&format!("line-{tag}"));
        let clock = Arc::new(FakeClock::at(local(18, 8, 59)));
        let projects = names
            .iter()
            .map(|name| {
                let project = ProjectSettings {
                    agent: format!("agent-{name}"),
                    schedule: Some(daily(9, 0)),
                    on: true,
                    ..ProjectSettings::default()
                };
                (name.to_string(), project)
            })
            .collect();
        let book = LineBook::open(&home, clock.clone()).unwrap();
        let rig = Rig {
            home,
            clock,
            app: AppSettings::default(),
            projects,
            usage: BTreeMap::new(),
            waiting_runs: BTreeMap::new(),
            held: BTreeSet::new(),
            window: BTreeSet::new(),
            book,
        };
        rig.look();
        rig
    }

    fn look(&self) {
        self.book.look(&self.projects).unwrap();
    }

    /// Look up to `to` as XSI does while awake, at the longest step that is
    /// still no sleep.
    fn run_to(&self, to: DateTime<Local>) {
        while self.clock.now() < to {
            let step = Duration::minutes(GAP_MINUTES).min(to - self.clock.now());
            self.clock.advance(step);
            self.look();
        }
    }

    /// The computer sleeps until `to`, then XSI looks.
    fn sleep_to(&self, to: DateTime<Local>) {
        self.clock.set(to);
        self.look();
    }

    /// XSI ends and starts again.
    fn restart(&mut self) {
        self.book = LineBook::open(&self.home, self.clock.clone()).unwrap();
    }

    fn settings(&self) -> Settings<'_> {
        Settings {
            app: &self.app,
            projects: &self.projects,
        }
    }

    fn world(&self) -> World<'_> {
        World {
            usage: &self.usage,
            waiting_runs: &self.waiting_runs,
            held_projects: &self.held,
            window_projects: &self.window,
        }
    }

    fn decide(&self) -> Decision {
        decide(
            &self.book.state(),
            self.settings(),
            &self.usage,
            &self.waiting_runs,
            &self.held,
            &self.window,
            &self.clock.now(),
        )
    }

    fn next(&self) -> Vec<String> {
        let decision = self.book.next(self.settings(), self.world()).unwrap();
        decision.start.into_iter().map(|s| s.project).collect()
    }

    fn press(&self, project: &str, yes: bool) -> Pressed {
        self.book
            .press_run_now(project, yes, self.settings(), self.world())
            .unwrap()
    }

    fn reasons(&self, project: &str) -> Vec<Reason> {
        self.decide()
            .waiting
            .into_iter()
            .find(|(name, _)| name == project)
            .map(|(_, reasons)| reasons)
            .unwrap_or_default()
    }

    fn skipped(&self, project: &str, why: Skip) -> u32 {
        self.book
            .state()
            .skipped
            .iter()
            .find(|s| s.project == project && s.why == why)
            .map_or(0, |s| s.count)
    }

    fn uses(&mut self, project: &str, percent: f64) {
        let usage = Usage {
            windows: vec![Window {
                name: "week".into(),
                used_percent: Some(percent),
                resets_at: None,
            }],
            ..Usage::default()
        };
        self.usage.insert(format!("agent-{project}"), usage);
    }
}

#[test]
fn a_turn_comes_up_and_starts_once() {
    let rig = Rig::new("once", &["a"]);
    assert!(rig.next().is_empty());
    rig.run_to(local(18, 9, 0));
    assert_eq!(rig.next(), ["a"]);
    assert!(rig.next().is_empty());
    assert_eq!(rig.book.state().running.len(), 1);
}

#[test]
fn sleeping_over_several_turns_brings_one_run_ten_minutes_after_waking() {
    let rig = Rig::new("sleep", &["a"]);
    rig.sleep_to(local(21, 13, 0));
    assert!(rig.next().is_empty());
    assert_eq!(
        rig.reasons("a"),
        [Reason::CatchUp {
            at: local(21, 13, 10).with_timezone(&Utc)
        }]
    );
    rig.run_to(local(21, 13, 9));
    assert!(rig.next().is_empty());
    rig.run_to(local(21, 13, 10));
    let decision = rig.book.next(rig.settings(), rig.world()).unwrap();
    assert_eq!(decision.start[0].kind, Kind::CatchUp);
    assert!(rig.book.state().turns.is_empty());
}

#[test]
fn sleeping_again_starts_the_ten_minutes_over() {
    let rig = Rig::new("again", &["a"]);
    rig.sleep_to(local(18, 12, 0));
    rig.run_to(local(18, 12, 8));
    rig.sleep_to(local(18, 14, 0));
    rig.run_to(local(18, 14, 9));
    assert!(rig.next().is_empty());
    rig.run_to(local(18, 14, 10));
    assert_eq!(rig.next(), ["a"]);
}

#[test]
fn turns_missed_while_one_is_in_line_are_counted() {
    let rig = Rig::new("in-line", &["a"]);
    rig.run_to(local(18, 9, 0));
    rig.sleep_to(local(20, 13, 0));
    assert_eq!(rig.skipped("a", Skip::AlreadyInLine), 2);
    assert_eq!(rig.book.state().turns.len(), 1);
}

#[test]
fn time_in_line_stays_uncounted_when_a_ready_run_is_held_again() {
    let rig = Rig::new("held-again", &["a"]);
    rig.press("a", false);
    rig.next();
    rig.book.wait_to_carry_on("a", None, false).unwrap();
    // 30 minutes ready in line, then 10 minutes at a limit.
    rig.run_to(local(18, 9, 29));
    let until = Some(local(18, 9, 39).with_timezone(&Utc));
    rig.book
        .limit_reached("agent-a", until, "limit hit")
        .unwrap();
    rig.run_to(local(18, 9, 39));
    rig.run_to(local(18, 9, 50));
    let carry = rig.book.state().carrying[0].clone();
    assert_eq!(carry.waited(local(18, 9, 50).into()), Duration::minutes(10));
}

#[test]
fn the_24_hours_go_on_when_a_run_waits_again() {
    let mut rig = Rig::new("waits-again", &["a"]);
    rig.press("a", false);
    rig.next();
    let until = |to: DateTime<Local>| Some(to.with_timezone(&Utc));
    let start = rig.clock.now();
    let first = start + Duration::hours(2);
    rig.book.wait_to_carry_on("a", until(first), false).unwrap();
    rig.run_to(first);
    assert_eq!(rig.next(), ["a"], "it carries on");
    // Its own work does not count, and neither does a restart lose the total.
    rig.run_to(first + Duration::hours(5));
    rig.restart();
    let second = rig.clock.now() + Duration::hours(3);
    let carry = rig.book.state().carrying[0].clone();
    assert_eq!(carry.waited(rig.clock.now().into()), Duration::hours(2));
    rig.next();
    rig.book
        .wait_to_carry_on("a", until(second), false)
        .unwrap();
    rig.run_to(second);
    let carry = rig.book.state().carrying[0].clone();
    assert_eq!(carry.waited(second.into()), Duration::hours(5));
}

#[test]
fn a_short_pause_in_the_looks_is_no_sleep() {
    let rig = Rig::new("short", &["a"]);
    rig.sleep_to(local(18, 9, 2));
    assert_eq!(rig.next(), ["a"], "3 minutes is not more than 3");
}

#[test]
fn with_catch_up_off_missed_turns_are_counted_as_skipped() {
    let mut rig = Rig::new("off-catch", &["a"]);
    rig.projects.get_mut("a").unwrap().catch_up = false;
    rig.sleep_to(local(21, 13, 0));
    assert!(rig.next().is_empty());
    assert_eq!(rig.skipped("a", Skip::Missed), 4);
    let line = rig.book.state().skipped[0].clone();
    assert_eq!(line.first, local(18, 9, 0));
    assert_eq!(line.last, local(21, 9, 0));
}

#[test]
fn a_restart_between_a_turn_and_its_start_loses_nothing() {
    let mut rig = Rig::new("restart", &["a", "b"]);
    rig.run_to(local(18, 9, 1));
    rig.restart();
    rig.look();
    assert_eq!(rig.next(), ["a"]);
    // And one with a run going: it carries on before anything else.
    rig.restart();
    rig.look();
    let decision = rig.book.next(rig.settings(), rig.world()).unwrap();
    assert_eq!(
        decision.start,
        [Start {
            project: "a".into(),
            kind: Kind::CarryOn { run: None }
        }]
    );
}

#[test]
fn xsi_not_running_over_a_turn_catches_up_at_the_start() {
    let mut rig = Rig::new("closed", &["a"]);
    rig.clock.set(local(18, 9, 1));
    rig.restart();
    rig.look();
    assert!(rig.next().is_empty(), "even after a minute away");
    rig.run_to(local(18, 9, 11));
    assert_eq!(rig.next(), ["a"]);
}

#[test]
fn one_and_three_places_and_the_project_longest_without_a_run_first() {
    let mut rig = Rig::new("places", &["a", "b", "c"]);
    rig.book.run_ended("a").unwrap();
    rig.run_to(local(18, 9, 0));
    // b and c never ran; a ran last.
    assert_eq!(rig.next(), ["b"]);
    assert_eq!(rig.reasons("c"), [Reason::NoPlace]);
    assert_eq!(rig.reasons("a"), [Reason::NoPlace]);
    rig.app.runs_at_once = 3;
    assert_eq!(rig.next(), ["c", "a"]);
    // Lowering the number stops nothing and starts nothing.
    rig.app.runs_at_once = 1;
    assert!(rig.next().is_empty());
    assert_eq!(rig.book.state().running.len(), 3);
}

#[test]
fn carrying_on_goes_before_run_now_and_run_now_before_turns() {
    let rig = Rig::new("order", &["a", "b", "c"]);
    assert_eq!(rig.press("c", false), Pressed::InLine);
    assert_eq!(rig.next(), ["c"]);
    rig.book.wait_to_carry_on("c", None, false).unwrap();
    rig.run_to(local(18, 9, 0));
    assert_eq!(rig.press("b", false), Pressed::InLine);
    let order = |rig: &Rig| {
        let project = rig.next().remove(0);
        rig.book.run_ended(&project).unwrap();
        project
    };
    assert_eq!([order(&rig), order(&rig), order(&rig)], ["c", "b", "a"]);
    // b's scheduled turn was taken by its Run now.
    assert!(rig.next().is_empty());
}

#[test]
fn turns_that_came_up_earlier_go_first() {
    let mut rig = Rig::new("earlier", &["a", "b"]);
    rig.projects.get_mut("a").unwrap().schedule = Some(daily(9, 30));
    rig.run_to(local(18, 9, 30));
    assert_eq!(rig.next(), ["b"]);
}

#[test]
fn a_turn_during_a_run_or_with_one_in_line_is_skipped() {
    let rig = Rig::new("skips", &["a", "b"]);
    rig.run_to(local(18, 9, 0));
    assert_eq!(rig.next(), ["a"]);
    rig.run_to(local(19, 9, 0));
    assert_eq!(rig.skipped("a", Skip::Running), 1);
    assert_eq!(rig.skipped("b", Skip::AlreadyInLine), 1);
}

#[test]
fn a_loop_on_the_project_and_the_waiting_limit_hold_turns() {
    let mut rig = Rig::new("held", &["a", "b"]);
    rig.app.runs_at_once = 3;
    rig.held.insert("a".into());
    rig.waiting_runs.insert("b".into(), 3);
    rig.run_to(local(18, 9, 0));
    assert!(rig.next().is_empty());
    assert_eq!(rig.reasons("a"), [Reason::Loop]);
    assert_eq!(
        rig.reasons("b"),
        [Reason::WaitingRuns {
            waiting: 3,
            limit: 3
        }]
    );
    rig.held.clear();
    rig.window.insert("a".into());
    assert!(
        rig.decide().start.iter().all(|s| s.project != "a"),
        "the window has its copy"
    );
    rig.window.clear();
    rig.waiting_runs.insert("b".into(), 2);
    assert_eq!(rig.next(), ["a", "b"]);
}

#[test]
fn no_new_run_past_the_usage_number_but_a_run_carries_on() {
    let mut rig = Rig::new("usage", &["a", "b", "c"]);
    rig.app.runs_at_once = 3;
    rig.press("c", false);
    assert_eq!(rig.next(), ["c"]);
    rig.book.wait_to_carry_on("c", None, false).unwrap();
    rig.uses("a", 80.0);
    rig.uses("c", 99.0);
    rig.run_to(local(18, 9, 0));
    // b reports nothing: nothing is held back, and that is said.
    let decision = rig.decide();
    let started: Vec<&str> = decision.start.iter().map(|s| s.project.as_str()).collect();
    assert_eq!(started, ["c", "b"]);
    assert_eq!(
        decision.notes,
        [("b".to_string(), NO_USAGE_NOTE.to_string())]
    );
    assert_eq!(
        rig.reasons("a"),
        [Reason::Usage {
            window: "week".into(),
            used: 80.0,
            limit: 80
        }]
    );
    rig.usage.get_mut("agent-a").unwrap().windows[0].resets_at = Some(local(18, 8, 0).into());
    assert!(
        rig.next().contains(&"a".to_string()),
        "the window has reset"
    );
}

#[test]
fn a_usage_limit_holds_only_its_agent_and_gives_one_turn_after() {
    for until in [Some(local(20, 12, 0).with_timezone(&Utc)), None] {
        let mut rig = Rig::new("limit", &["a", "b"]);
        rig.app.runs_at_once = 3;
        rig.book
            .limit_reached("agent-a", until, "limit hit")
            .unwrap();
        rig.run_to(local(18, 9, 0));
        assert_eq!(rig.next(), ["b"]);
        rig.book.run_ended("b").unwrap();
        assert_eq!(
            rig.reasons("a"),
            [Reason::AgentAtLimit {
                agent: "agent-a".into(),
                until
            }]
        );
        assert!(matches!(rig.press("a", true), Pressed::Refused(_)));
        rig.run_to(local(20, 12, 0));
        if until.is_none() {
            assert!(!rig.next().contains(&"a".to_string()));
            rig.book.limit_over("agent-a").unwrap();
        }
        assert!(rig.next().contains(&"a".to_string()));
        assert!(rig.book.state().turns.iter().all(|t| t.project != "a"));
    }
}

#[test]
fn a_run_stopped_for_later_waits_to_be_asked_and_counts_no_time_in_line() {
    let rig = Rig::new("later", &["a", "b"]);
    rig.press("a", false);
    rig.next();
    rig.book.wait_to_carry_on("a", None, true).unwrap();
    assert_eq!(rig.reasons("a"), [Reason::CarryOnLater]);
    rig.press("b", false);
    assert_eq!(rig.next(), ["b"], "the place was given up");
    rig.run_to(local(18, 9, 5));
    rig.book.carry_on("a").unwrap();
    rig.run_to(local(18, 10, 0));
    let carry = rig.book.state().carrying[0].clone();
    assert_eq!(carry.waited(local(18, 10, 0).into()), Duration::minutes(6));
}

#[test]
fn a_pause_drops_turns_over_a_set_time_and_run_now_still_works() {
    let rig = Rig::new("pause", &["a", "b"]);
    rig.book.pause(PauseLength::Hours(2)).unwrap();
    rig.run_to(local(18, 9, 1));
    assert!(rig.next().is_empty());
    assert_eq!(rig.skipped("a", Skip::Paused), 1);
    assert_eq!(rig.press("a", false), Pressed::InLine);
    assert_eq!(rig.next(), ["a"]);
    // Never caught up, not even after a sleep past the pause's end.
    rig.book.run_ended("a").unwrap();
    rig.sleep_to(local(18, 15, 0));
    rig.run_to(local(18, 15, 30));
    assert!(rig.next().is_empty());
}

#[test]
fn a_pause_until_resumed_empties_the_line() {
    let rig = Rig::new("empty", &["a"]);
    rig.run_to(local(18, 9, 0));
    rig.book.pause(PauseLength::UntilResumed).unwrap();
    assert!(rig.book.state().turns.is_empty());
    rig.run_to(local(19, 9, 1));
    rig.book.resume().unwrap();
    rig.sleep_to(local(19, 12, 0));
    assert!(rig.book.state().turns.is_empty());
    rig.run_to(local(20, 9, 0));
    assert_eq!(rig.next(), ["a"]);
}

#[test]
fn a_project_switched_off_leaves_the_line() {
    let mut rig = Rig::new("switch", &["a"]);
    rig.run_to(local(18, 9, 0));
    rig.projects.get_mut("a").unwrap().on = false;
    assert!(rig.next().is_empty());
    assert!(rig.book.state().turns.is_empty());
    assert_eq!(rig.skipped("a", Skip::Off), 1);
}

#[test]
fn run_now_asks_once_with_every_reason_and_can_be_taken_back() {
    let mut rig = Rig::new("ask", &["a"]);
    rig.uses("a", 91.0);
    rig.waiting_runs.insert("a".into(), 4);
    let Pressed::Ask(question) = rig.press("a", false) else {
        panic!("not asked");
    };
    assert!(question.contains("91%") && question.contains("approval: 4"));
    assert!(question.ends_with("Run now anyway?"), "{question}");
    assert!(rig.book.state().presses.is_empty());
    assert_eq!(rig.press("a", true), Pressed::InLine);
    assert!(rig.book.take_back("a").unwrap());
    assert!(!rig.book.take_back("a").unwrap());
    assert!(rig.next().is_empty());
    rig.press("a", true);
    assert_eq!(rig.next(), ["a"]);
}

#[test]
fn run_now_is_refused_during_a_run_with_its_step_and_start() {
    let rig = Rig::new("refused", &["a"]);
    rig.press("a", false);
    rig.next();
    rig.book.set_step("a", 4, "Plan").unwrap();
    assert_eq!(
        rig.press("a", true),
        Pressed::Refused("A run of this project is going: step Plan, started 08:59.".into())
    );
}

#[test]
fn set_step_writes_only_on_a_change() {
    let rig = Rig::new("set-step", &["a"]);
    rig.press("a", false);
    rig.next();
    rig.book.set_step("a", 4, "plan").unwrap();
    let file = line_file(&rig.home);
    // A marker after the file's text shows whether it is written again.
    let marked = format!(
        "{}


",
        std::fs::read_to_string(&file).unwrap()
    );
    std::fs::write(&file, &marked).unwrap();
    rig.book.set_step("a", 4, "plan").unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), marked);
    // A different step is written.
    rig.book.set_step("a", 4, "document").unwrap();
    let written = std::fs::read_to_string(&file).unwrap();
    assert!(
        written.contains("\"document\"") && written != marked,
        "{written}"
    );
    assert_eq!(rig.book.state().running[0].step, "document");
}

#[test]
fn every_reason_has_plain_words() {
    let now = local(18, 9, 0);
    let at = local(19, 10, 0).with_timezone(&Utc);
    let all = [
        Reason::NoPlace,
        Reason::CatchUp { at },
        Reason::AgentAtLimit {
            agent: "claude".into(),
            until: Some(at),
        },
        Reason::AgentAtLimit {
            agent: "claude".into(),
            until: None,
        },
        Reason::Usage {
            window: "week".into(),
            used: 85.0,
            limit: 80,
        },
        Reason::WaitingRuns {
            waiting: 3,
            limit: 3,
        },
        Reason::Loop,
        Reason::CarryOnLater,
        Reason::NotBefore { at },
        Reason::NoSettings,
    ];
    for reason in all {
        assert!(reason.words(&now).ends_with('.'), "{reason:?}");
    }
    assert_eq!(
        Reason::NotBefore { at }.words(&now),
        "It carries on at Sat 19 Dec 10:00."
    );
}

#[test]
fn the_same_input_gives_the_same_answer_and_changes_nothing() {
    let rig = Rig::new("pure", &["a", "b"]);
    rig.run_to(local(18, 9, 0));
    let before = rig.book.state();
    assert_eq!(rig.decide(), rig.decide());
    assert_eq!(rig.book.state(), before);
}

#[test]
fn a_set_time_over_each_clock_change_joins_the_line_once() {
    for (month, day, hour) in [(3, 29, 2), (10, 25, 2)] {
        let at = |h: u32, m: u32| {
            Zone.from_local_datetime(
                &NaiveDate::from_ymd_opt(2026, month, day)
                    .unwrap()
                    .and_hms_opt(h, m, 0)
                    .unwrap(),
            )
            .earliest()
            .unwrap()
        };
        let project = ProjectSettings {
            schedule: Some(daily(hour, 30)),
            on: true,
            ..ProjectSettings::default()
        };
        let projects = BTreeMap::from([("a".to_string(), project)]);
        let mut state = LineState::default();
        let mut now = at(0, 0);
        observe(&mut state, &projects, true, &now);
        let mut joined = 0;
        while now < at(5, 0) {
            now += Duration::minutes(1);
            observe(&mut state, &projects, false, &now);
            joined += state.turns.drain(..).count();
        }
        assert_eq!(joined, 1, "month {month}");
    }
}

#[test]
fn a_broken_line_file_is_reported_and_kept() {
    let home = temp_dir("line-broken");
    std::fs::write(line_file(&home), "{oops").unwrap();
    let clock = Arc::new(FakeClock::at(local(18, 9, 0)));
    let Err(StoreError::Broken { kept, .. }) = LineBook::open(&home, clock.clone()) else {
        panic!("not reported");
    };
    assert_eq!(std::fs::read_to_string(kept).unwrap(), "{oops");
    assert!(LineBook::open(&home, clock).is_ok());
}

#[test]
fn a_newer_line_file_stops_xsi_from_writing_it() {
    let home = temp_dir("line-newer");
    std::fs::write(line_file(&home), "{\"schema\":9}").unwrap();
    let clock = Arc::new(FakeClock::at(local(18, 9, 0)));
    assert!(matches!(
        LineBook::open(&home, clock),
        Err(StoreError::Newer { schema: 9, .. })
    ));
}

#[test]
fn a_write_that_fails_changes_nothing() {
    let rig = Rig::new("fails", &["a"]);
    std::fs::write(line_file(&rig.home), "{\"schema\":9}").unwrap();
    assert!(rig
        .book
        .press_run_now("a", false, rig.settings(), rig.world())
        .is_err());
    assert!(rig.book.state().presses.is_empty());
}
