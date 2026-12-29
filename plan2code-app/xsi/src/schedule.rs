//! When a project's turns come up: set times on chosen days in local time, or
//! a repeat counted from turn to turn.

use std::str::FromStr;

use chrono::{DateTime, Duration, NaiveTime, TimeZone, Timelike, Utc, Weekday};
use croner::Cron;
use serde::{Deserialize, Serialize};

/// The shortest repeat a person may set.
pub const SHORTEST_REPEAT_MINUTES: u32 = 30;

/// The most turns one look counts: over a year of the shortest repeat.
const MOST_TURNS: usize = 20_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Schedule {
    SetTimes {
        days: Vec<Weekday>,
        times: Vec<NaiveTime>,
    },
    Repeat {
        minutes: u32,
        /// When the schedule was set: turns are counted from here, so
        /// neither a run nor Run now moves them.
        from: DateTime<Utc>,
    },
}

impl Schedule {
    /// Why this schedule cannot be used, in words for the window.
    pub fn check(&self) -> Result<(), String> {
        match self {
            Schedule::SetTimes { days, .. } if days.is_empty() => {
                Err("Pick at least one day.".into())
            }
            Schedule::SetTimes { times, .. } if times.is_empty() => {
                Err("Pick at least one time.".into())
            }
            Schedule::Repeat { minutes, .. } if *minutes < SHORTEST_REPEAT_MINUTES => Err(format!(
                "A repeat cannot be shorter than {SHORTEST_REPEAT_MINUTES} minutes."
            )),
            _ => Ok(()),
        }
    }
}

/// One cron pattern per set time. Each names a single minute and hour, so
/// croner runs a time a clock change skips once right after it, and a time
/// that happens twice once.
fn patterns(days: &[Weekday], times: &[NaiveTime]) -> Vec<Cron> {
    let days = days
        .iter()
        .map(|day| day.num_days_from_sunday().to_string())
        .collect::<Vec<_>>()
        .join(",");
    times
        .iter()
        .filter_map(|time| {
            Cron::from_str(&format!("{} {} * * {days}", time.minute(), time.hour())).ok()
        })
        .collect()
}

/// The turns after `last_seen`, up to and at `now`, oldest first. An unusable
/// schedule has none.
pub fn due_turns<Tz: TimeZone>(
    schedule: &Schedule,
    last_seen: &DateTime<Tz>,
    now: &DateTime<Tz>,
) -> Vec<DateTime<Tz>> {
    if schedule.check().is_err() || now <= last_seen {
        return Vec::new();
    }
    let mut turns = Vec::new();
    match schedule {
        Schedule::SetTimes { days, times } => {
            for cron in patterns(days, times) {
                let mut after = last_seen.clone();
                while turns.len() < MOST_TURNS {
                    match cron.find_next_occurrence(&after, false) {
                        Ok(turn) if turn <= *now && turn > after => {
                            turns.push(turn.clone());
                            after = turn;
                        }
                        _ => break,
                    }
                }
            }
            // Two set times inside one skipped hour come to the same moment.
            turns.sort();
            turns.dedup();
        }
        Schedule::Repeat { minutes, from } => {
            let step = i64::from(*minutes) * 60;
            let since = last_seen.timestamp() - from.timestamp();
            let mut turn = from.timestamp() + step * (since.div_euclid(step) + 1).max(1);
            while turn <= now.timestamp() && turns.len() < MOST_TURNS {
                if let Some(at) =
                    from.checked_add_signed(Duration::seconds(turn - from.timestamp()))
                {
                    turns.push(at.with_timezone(&now.timezone()));
                }
                turn += step;
            }
        }
    }
    turns
}

/// A time zone with two clock changes, for the tests here and in `line`.
#[cfg(test)]
pub(crate) mod test_zone {
    use chrono::{FixedOffset, MappedLocalTime, NaiveDate, NaiveDateTime, Offset, TimeZone};

    /// UTC+1, and UTC+2 from 2026-03-29 02:00 (when clocks jump to 03:00) to
    /// 2026-10-25 03:00 (when they fall back to 02:00).
    #[derive(Clone, Copy, Debug)]
    pub(crate) struct Zone;

    #[derive(Clone, Copy, Debug)]
    pub(crate) struct ZoneOffset(FixedOffset);

    impl Offset for ZoneOffset {
        fn fix(&self) -> FixedOffset {
            self.0
        }
    }

    impl std::fmt::Display for ZoneOffset {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            self.0.fmt(f)
        }
    }

    fn hours(n: i32) -> ZoneOffset {
        ZoneOffset(FixedOffset::east_opt(n * 3600).unwrap())
    }

    fn utc(month: u32, day: u32, hour: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(2026, month, day)
            .unwrap()
            .and_hms_opt(hour, 0, 0)
            .unwrap()
    }

    impl TimeZone for Zone {
        type Offset = ZoneOffset;

        fn from_offset(_: &ZoneOffset) -> Zone {
            Zone
        }

        fn offset_from_local_date(&self, date: &NaiveDate) -> MappedLocalTime<ZoneOffset> {
            self.offset_from_local_datetime(&date.and_hms_opt(12, 0, 0).unwrap())
        }

        fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> MappedLocalTime<ZoneOffset> {
            let fits = |n: i32| {
                let as_utc = *local - chrono::Duration::hours(n.into());
                self.offset_from_utc_datetime(&as_utc).0 == hours(n).0
            };
            match (fits(2), fits(1)) {
                // The earlier moment is the one on the larger offset.
                (true, true) => MappedLocalTime::Ambiguous(hours(2), hours(1)),
                (true, false) => MappedLocalTime::Single(hours(2)),
                (false, true) => MappedLocalTime::Single(hours(1)),
                (false, false) => MappedLocalTime::None,
            }
        }

        fn offset_from_utc_date(&self, date: &NaiveDate) -> ZoneOffset {
            self.offset_from_utc_datetime(&date.and_hms_opt(12, 0, 0).unwrap())
        }

        fn offset_from_utc_datetime(&self, at: &NaiveDateTime) -> ZoneOffset {
            if *at >= utc(3, 29, 1) && *at < utc(10, 25, 1) {
                hours(2)
            } else {
                hours(1)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_zone::Zone;
    use super::*;
    use chrono::NaiveDate;

    fn at(month: u32, day: u32, hour: u32, minute: u32) -> DateTime<Zone> {
        Zone.from_local_datetime(
            &NaiveDate::from_ymd_opt(2026, month, day)
                .unwrap()
                .and_hms_opt(hour, minute, 0)
                .unwrap(),
        )
        .earliest()
        .unwrap()
    }

    fn time(hour: u32, minute: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(hour, minute, 0).unwrap()
    }

    fn every_day(times: &[NaiveTime]) -> Schedule {
        use Weekday::*;
        Schedule::SetTimes {
            days: vec![Mon, Tue, Wed, Thu, Fri, Sat, Sun],
            times: times.to_vec(),
        }
    }

    fn shown(turns: &[DateTime<Zone>]) -> Vec<String> {
        turns
            .iter()
            .map(|t| t.naive_local().format("%m-%d %H:%M").to_string())
            .collect()
    }

    #[test]
    fn set_times_come_up_on_the_chosen_days_only() {
        // 2026-12-18 is a Friday.
        let schedule = Schedule::SetTimes {
            days: vec![Weekday::Fri, Weekday::Mon],
            times: vec![time(18, 0), time(9, 30)],
        };
        let turns = due_turns(&schedule, &at(12, 18, 0, 0), &at(12, 21, 9, 30));
        assert_eq!(shown(&turns), ["12-18 09:30", "12-18 18:00", "12-21 09:30"]);
        // A turn already looked at does not come up again.
        assert!(due_turns(&schedule, &at(12, 21, 9, 30), &at(12, 21, 9, 31)).is_empty());
    }

    #[test]
    fn a_time_the_clocks_skip_runs_once_right_after() {
        let schedule = every_day(&[time(2, 15), time(2, 45)]);
        let turns = due_turns(&schedule, &at(3, 29, 0, 0), &at(3, 29, 12, 0));
        assert_eq!(shown(&turns), ["03-29 03:00"]);
    }

    #[test]
    fn a_time_that_happens_twice_runs_once() {
        let schedule = every_day(&[time(2, 30)]);
        let before = at(10, 25, 0, 0);
        let after = at(10, 25, 12, 0);
        assert_eq!(
            shown(&due_turns(&schedule, &before, &after)),
            ["10-25 02:30"]
        );
        // Looked at between the two 02:30s: the second brings nothing.
        let first = due_turns(&schedule, &before, &after)[0];
        assert!(due_turns(&schedule, &first, &after).is_empty());
    }

    #[test]
    fn a_repeat_counts_from_when_it_was_set() {
        let from = at(12, 18, 10, 0).with_timezone(&Utc);
        let schedule = Schedule::Repeat { minutes: 45, from };
        let turns = due_turns(&schedule, &at(12, 18, 10, 0), &at(12, 18, 12, 20));
        assert_eq!(shown(&turns), ["12-18 10:45", "12-18 11:30", "12-18 12:15"]);
        // A late look does not move the later turns.
        let turns = due_turns(&schedule, &at(12, 18, 12, 20), &at(12, 18, 13, 0));
        assert_eq!(shown(&turns), ["12-18 13:00"]);
        // Nothing before the moment it was set.
        assert!(due_turns(&schedule, &at(12, 18, 7, 0), &at(12, 18, 10, 44)).is_empty());
    }

    #[test]
    fn a_repeat_keeps_its_spacing_over_both_clock_changes() {
        for (month, day) in [(3, 29), (10, 25)] {
            let start = at(month, day, 0, 0);
            let schedule = Schedule::Repeat {
                minutes: 60,
                from: start.with_timezone(&Utc),
            };
            let end = start + Duration::hours(6);
            let turns = due_turns(&schedule, &start, &end);
            assert_eq!(turns.len(), 6);
            assert!(turns
                .windows(2)
                .all(|pair| pair[1] - pair[0] == Duration::hours(1)));
        }
    }

    #[test]
    fn unusable_schedules_are_refused_and_bring_no_turn() {
        let from = at(12, 18, 0, 0).with_timezone(&Utc);
        for schedule in [
            Schedule::Repeat { minutes: 29, from },
            Schedule::SetTimes {
                days: Vec::new(),
                times: vec![time(9, 0)],
            },
            every_day(&[]),
        ] {
            assert!(schedule.check().is_err(), "{schedule:?}");
            assert!(due_turns(&schedule, &at(12, 18, 0, 0), &at(12, 19, 0, 0)).is_empty());
        }
        assert!(Schedule::Repeat { minutes: 30, from }.check().is_ok());
    }
}
