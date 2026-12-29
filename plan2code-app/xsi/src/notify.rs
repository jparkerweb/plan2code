//! When XSI notifies: only when something needs the person. What happens while
//! the person is away is gathered into one notification. The rules are pure;
//! `main.rs` shows what they hand back.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use chrono::{DateTime, Duration, Utc};

use crate::approve;
use crate::outside::GOT_OUT_FIRST;
use crate::run::ending::EndKind;
use crate::run_log;
use crate::settings::{load_projects, ProjectSettings};
use crate::store::check_not_lost;

/// With the window not focused and no press for this long, the person is away.
pub const AWAY_AFTER_MINUTES: i64 = 10;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A run is ready to judge.
    Ready,
    /// A run broke or could not start.
    Broke,
    RuleBroken,
    /// Something of a run is already on a server.
    GotOut,
    /// The limit of runs waiting for approval is reached.
    WaitingLimit,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Event {
    pub project: String,
    pub run: Option<u32>,
    pub kind: Kind,
}

impl Event {
    pub fn words(&self) -> String {
        let run = self
            .run
            .map_or_else(String::new, |n| format!("Run {n} of "));
        let name = &self.project;
        match self.kind {
            Kind::Ready => format!("{run}{name} is ready to judge."),
            Kind::Broke => format!("{run}{name} did not work out."),
            Kind::RuleBroken => format!("{run}{name} broke a rule."),
            Kind::GotOut => format!("{run}{name}: something is already on a server."),
            Kind::WaitingLimit => {
                format!("{name} has as many runs waiting for you as it may.")
            }
        }
    }
}

/// What an ended run is, if the person should hear of it.
pub fn kind_of(ending: EndKind, why: &str) -> Option<Kind> {
    Some(match ending {
        // The person stopped it, or it had nothing to do.
        EndKind::NothingWorthDoing | EndKind::TooBig | EndKind::StoppedByYou => return None,
        EndKind::Finished => Kind::Ready,
        EndKind::BrokePartway if why.starts_with(GOT_OUT_FIRST) => Kind::GotOut,
        EndKind::BrokePartway if why.contains("broke a rule") => Kind::RuleBroken,
        _ => Kind::Broke,
    })
}

/// What has been told of already, so a change is told once.
#[derive(Debug, Default)]
pub struct Seen {
    ended: BTreeSet<(String, u32)>,
    full: BTreeSet<String>,
}

/// The ended runs and the projects at their waiting limit, now.
#[derive(Debug, Default)]
pub struct Picture {
    pub ended: Vec<(String, u32, EndKind, String)>,
    pub waiting: BTreeMap<String, (u32, u32)>,
    /// The runs in each log that could be read.
    pub logged: BTreeMap<String, BTreeSet<u32>>,
}

pub fn picture(home: &Path, projects: &BTreeMap<String, ProjectSettings>) -> Picture {
    let mut picture = Picture::default();
    for (name, project) in projects {
        let log = run_log::load(home, name);
        // A damaged log is empty until it is repaired: that says nothing.
        if let (Ok(log), Ok(())) = (&log, check_not_lost(&run_log::log_file(home, name))) {
            let runs = log.entries.iter().map(|e| e.run).collect();
            picture.logged.insert(name.clone(), runs);
        }
        for entry in log.unwrap_or_default().entries {
            if let Some(ending) = entry.ending {
                picture.ended.push((
                    name.clone(),
                    entry.run,
                    ending,
                    entry.why.unwrap_or_default(),
                ));
            }
        }
        let waiting = approve::waiting_runs(home, name).map_or(0, |r| r.len() as u32);
        picture
            .waiting
            .insert(name.clone(), (waiting, project.limits.waiting_runs));
    }
    picture
}

impl Seen {
    /// What is new in `picture` since the last look.
    pub fn look(&mut self, picture: &Picture) -> Vec<Event> {
        // A project deleted and added again under its old name counts its runs
        // from 1 again: what was told of the old ones must not hush the new.
        self.ended
            .retain(|(project, run)| match picture.logged.get(project) {
                Some(runs) => runs.contains(run),
                None => true,
            });
        let mut events = Vec::new();
        for (project, run, ending, why) in &picture.ended {
            if !self.ended.insert((project.clone(), *run)) {
                continue;
            }
            if let Some(kind) = kind_of(*ending, why) {
                events.push(Event {
                    project: project.clone(),
                    run: Some(*run),
                    kind,
                });
            }
        }
        for (project, (waiting, limit)) in &picture.waiting {
            if waiting < limit {
                self.full.remove(project);
            } else if self.full.insert(project.clone()) {
                events.push(Event {
                    project: project.clone(),
                    run: None,
                    kind: Kind::WaitingLimit,
                });
            }
        }
        events
    }
}

/// Whether the switch of the project lets `event` through. Something that left
/// the computer is told whatever the switch says.
pub fn allowed(event: &Event, projects: &BTreeMap<String, ProjectSettings>) -> bool {
    event.kind == Kind::GotOut
        || projects
            .get(&event.project)
            .is_some_and(|p| p.notifications)
}

/// Holds what happens while the person is away, to tell it as one.
#[derive(Debug, Default)]
pub struct Gate {
    held: Vec<Event>,
    since: Option<DateTime<Utc>>,
}

impl Gate {
    /// What to show now, if anything. Present, each batch goes at once. Away,
    /// it is held and goes as one when the person is back, or after the away
    /// time so someone with only the icon still hears of it. Something that
    /// got out never waits, and takes what is held with it.
    pub fn take(&mut self, new: Vec<Event>, away: bool, now: DateTime<Utc>) -> Option<Vec<Event>> {
        if !new.is_empty() {
            self.since.get_or_insert(now);
        }
        self.held.extend(new);
        if self.held.is_empty() {
            return None;
        }
        let urgent = self.held.iter().any(|e| e.kind == Kind::GotOut);
        let waited = self
            .since
            .is_some_and(|since| now - since >= Duration::minutes(AWAY_AFTER_MINUTES));
        if away && !urgent && !waited {
            return None;
        }
        self.since = None;
        Some(std::mem::take(&mut self.held))
    }
}

/// Away: not looking at the window, and not for a while.
pub fn away(focused: bool, last_press: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    !focused && last_press.is_none_or(|at| now - at >= Duration::minutes(AWAY_AFTER_MINUTES))
}

/// One notification's title and words.
pub fn message(events: &[Event]) -> (String, String) {
    match events {
        [one] => ("XSI".into(), one.words()),
        many => (
            format!("XSI: {} things need you", many.len()),
            many.iter().map(Event::words).collect::<Vec<_>>().join("\n"),
        ),
    }
}

/// The notification watcher of the running program.
#[derive(Debug, Default)]
pub struct Watcher {
    seen: Seen,
    gate: Gate,
}

impl Watcher {
    /// Everything there is now counts as told of: only what happens from here
    /// on is told.
    pub fn new(home: &Path) -> Watcher {
        let (projects, _) = load_projects(home);
        let mut watcher = Watcher::default();
        let _ = watcher.seen.look(&picture(home, &projects));
        watcher
    }

    pub fn look(
        &mut self,
        home: &Path,
        away: bool,
        now: DateTime<Utc>,
    ) -> Option<(String, String)> {
        let (projects, _) = load_projects(home);
        let events = self
            .seen
            .look(&picture(home, &projects))
            .into_iter()
            .filter(|event| allowed(event, &projects))
            .collect();
        self.gate
            .take(events, away, now)
            .map(|events| message(&events))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(minute: i64) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).unwrap() + Duration::minutes(minute)
    }

    fn ended(run: u32, kind: EndKind, why: &str) -> (String, u32, EndKind, String) {
        ("kiln".into(), run, kind, why.into())
    }

    fn event(kind: Kind) -> Event {
        Event {
            project: "kiln".into(),
            run: Some(1),
            kind,
        }
    }

    #[test]
    fn only_endings_that_need_the_person_are_told() {
        assert_eq!(kind_of(EndKind::Finished, ""), Some(Kind::Ready));
        assert_eq!(kind_of(EndKind::CouldNotStart, "x"), Some(Kind::Broke));
        assert_eq!(kind_of(EndKind::CutOff, "x"), Some(Kind::Broke));
        assert_eq!(
            kind_of(EndKind::BrokePartway, "It failed: it broke a rule: no."),
            Some(Kind::RuleBroken)
        );
        let got_out = format!("{GOT_OUT_FIRST} refs/heads/x");
        assert_eq!(kind_of(EndKind::BrokePartway, &got_out), Some(Kind::GotOut));
        for quiet in [
            EndKind::NothingWorthDoing,
            EndKind::TooBig,
            EndKind::StoppedByYou,
        ] {
            assert_eq!(kind_of(quiet, ""), None);
        }
    }

    #[test]
    fn each_change_is_told_once_and_the_waiting_limit_when_reached() {
        let mut seen = Seen::default();
        let mut picture = Picture::default();
        picture.ended.push(ended(1, EndKind::Finished, ""));
        picture.waiting.insert("kiln".into(), (1, 2));
        assert_eq!(seen.look(&picture), [event(Kind::Ready)]);
        assert!(seen.look(&picture).is_empty());
        picture.waiting.insert("kiln".into(), (2, 2));
        let found = seen.look(&picture);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, Kind::WaitingLimit);
        assert!(seen.look(&picture).is_empty());
        picture.waiting.insert("kiln".into(), (0, 2));
        assert!(seen.look(&picture).is_empty());
        picture.waiting.insert("kiln".into(), (2, 2));
        assert_eq!(seen.look(&picture).len(), 1);
    }

    #[test]
    fn a_project_added_again_is_told_of_its_first_run() {
        let mut seen = Seen::default();
        let mut picture = Picture::default();
        picture.ended.push(ended(1, EndKind::Finished, ""));
        picture.logged.insert("kiln".into(), BTreeSet::from([1]));
        assert_eq!(seen.look(&picture).len(), 1);
        assert!(seen.look(&picture).is_empty());
        // Its log cannot be read, then it is back: nothing is told twice.
        assert!(seen.look(&Picture::default()).is_empty());
        assert!(seen.look(&picture).is_empty());
        // Deleted and added again: a new log, and a new run 1.
        let mut empty = Picture::default();
        empty.logged.insert("kiln".into(), BTreeSet::new());
        assert!(seen.look(&empty).is_empty());
        assert_eq!(seen.look(&picture).len(), 1);
    }

    #[test]
    fn what_happens_while_away_comes_as_one() {
        let mut gate = Gate::default();
        assert!(gate.take(vec![event(Kind::Ready)], true, at(0)).is_none());
        assert!(gate.take(vec![event(Kind::Broke)], true, at(5)).is_none());
        let one = gate.take(Vec::new(), false, at(6)).unwrap();
        assert_eq!(one.len(), 2);
        assert_eq!(message(&one).0, "XSI: 2 things need you");
        assert!(gate.take(Vec::new(), true, at(60)).is_none());
        // Never back: it still comes, after the away time.
        assert!(gate.take(vec![event(Kind::Ready)], true, at(61)).is_none());
        assert_eq!(gate.take(Vec::new(), true, at(71)).unwrap().len(), 1);
        // Something that got out never waits.
        assert!(gate.take(vec![event(Kind::GotOut)], true, at(80)).is_some());
        // Present: at once.
        assert!(gate.take(vec![event(Kind::Ready)], false, at(81)).is_some());
    }

    #[test]
    fn away_is_unfocused_with_no_press_for_ten_minutes() {
        assert!(!away(true, None, at(0)));
        assert!(!away(false, Some(at(0)), at(9)));
        assert!(away(false, Some(at(0)), at(10)));
        assert!(away(false, None, at(0)));
    }

    #[test]
    fn the_switch_stops_all_but_what_left_the_computer() {
        let mut projects = BTreeMap::new();
        let project = ProjectSettings {
            notifications: false,
            ..ProjectSettings::default()
        };
        projects.insert("kiln".to_string(), project);
        assert!(!allowed(&event(Kind::Ready), &projects));
        assert!(allowed(&event(Kind::GotOut), &projects));
    }
}
