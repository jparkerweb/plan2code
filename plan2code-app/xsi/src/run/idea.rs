//! The first step of a run: an agent reads the goals, the person's ideas, the
//! leftovers, the ideas that ended and the project, weighs three to five ideas
//! with five tests and writes `specs/_xsi/idea.json` and `idea.md`. XSI then
//! checks what it wrote. This file also keeps `leftovers.json` (good ideas
//! that lost, the rest of a cut idea, and the ideas that ended, with why),
//! decides whether an idea that ended may come back, and asks a read-only
//! agent for goal and idea suggestions.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::answers::Challenges;
use super::record::EndKind;
use super::steps::{StepAgent, StepJob};
use super::XSI_SPEC_DIR;
use crate::agent_runner::Outcome;
use crate::guard;
use crate::settings::{project_file, saving, ProjectSettings};
use crate::store::{read_json, write_json, Stored};

pub const IDEA_JSON: &str = "specs/_xsi/idea.json";
pub const IDEA_MD: &str = "specs/_xsi/idea.md";
/// The headings of the idea note Pathfinder starts from.
pub const NOTE_HEADINGS: [&str; 7] = [
    "## The idea",
    "## The goal",
    "## Who notices",
    "## How it is checked",
    "## Cut for later",
    "## The challenge",
    "## Why the others lost",
];
/// How long a suggestion may take.
pub const SUGGEST_LIMIT: Duration = Duration::from_secs(10 * 60);

/* ----------------------------------------------------------- idea.json */

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Test {
    pub pass: bool,
    pub why: String,
}

/// The five tests, each with a verdict.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Tests {
    pub serves_goal: Option<Test>,
    pub someone_notices: Option<Test>,
    pub can_be_checked: Option<Test>,
    pub not_in_log: Option<Test>,
    pub nothing_off_limits: Option<Test>,
}

impl Tests {
    fn all(&self) -> [(&'static str, &Option<Test>); 5] {
        [
            ("servesGoal", &self.serves_goal),
            ("someoneNotices", &self.someone_notices),
            ("canBeChecked", &self.can_be_checked),
            ("notInLog", &self.not_in_log),
            ("nothingOffLimits", &self.nothing_off_limits),
        ]
    }

    pub fn pass_all(&self) -> bool {
        self.all()
            .iter()
            .all(|(_, t)| t.as_ref().is_some_and(|t| t.pass))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Person,
    #[default]
    Agent,
    Leftover,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Idea {
    pub text: String,
    pub source: Source,
    /// The goal it serves, word for word, or empty.
    pub goal: String,
    pub tests: Tests,
    /// The gain for its size, in a few words.
    pub gain: String,
    /// The files and folders it would touch.
    pub files: Vec<String>,
    /// For an idea that was not picked: why it lost.
    pub lost_because: String,
    /// For the pick: what was cut off for later.
    pub cut_for_later: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IdeaFile {
    pub ideas: Vec<Idea>,
    /// The picked idea's text, or none.
    pub pick: Option<String>,
    /// The challenge of the pick.
    pub challenge: Option<u32>,
    /// Why nothing was picked.
    pub nothing_worth_doing: Option<String>,
}

impl IdeaFile {
    pub fn picked(&self) -> Option<&Idea> {
        let pick = self.pick.as_deref()?;
        self.ideas.iter().find(|i| same_text(&i.text, pick))
    }
}

pub fn same_text(a: &str, b: &str) -> bool {
    let fold = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .trim_end_matches('.')
            .to_lowercase()
    };
    fold(a) == fold(b)
}

/// What the idea step decided, once its files pass the check.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Picked {
    Idea {
        idea: Box<Idea>,
        challenge: u32,
        file: IdeaFile,
    },
    /// Nothing passed: the run ends here with the reason.
    Nothing { reason: String, file: IdeaFile },
}

/// Check the idea step's files: three to five ideas, a verdict per test for
/// each, one pick that passes all five and names an existing goal, touches
/// no off-limits file, did not end for good (`ended`, weighed at the project's
/// `commit`), and has its challenge recorded; and the note with its parts.
/// Every problem found is listed.
pub fn check_idea(
    copy: &Path,
    run_dir: &Path,
    project: &ProjectSettings,
    ended: &[EndedIdea],
    commit: &str,
) -> Result<Picked, Vec<String>> {
    let mut problems = Vec::new();
    let file: IdeaFile = match std::fs::read_to_string(copy.join(IDEA_JSON)) {
        Err(_) => return Err(vec![format!("{IDEA_JSON} is missing.")]),
        Ok(text) => match serde_json::from_str(&text) {
            Ok(file) => file,
            Err(e) => return Err(vec![format!("{IDEA_JSON} does not read: {e}")]),
        },
    };
    if !(3..=5).contains(&file.ideas.len()) {
        problems.push(format!(
            "{IDEA_JSON} weighs {} ideas; it must weigh three to five.",
            file.ideas.len()
        ));
    }
    for idea in &file.ideas {
        if idea.text.trim().is_empty() {
            problems.push("An idea has no text.".into());
        }
        for (name, test) in idea.tests.all() {
            if !test.as_ref().is_some_and(|t| !t.why.trim().is_empty()) {
                problems.push(format!(
                    "The idea \"{}\" has no verdict with a reason for the test {name}.",
                    idea.text
                ));
            }
        }
    }
    let goal_exists = |goal: &str| project.goals.iter().any(|g| same_text(g, goal));
    let outcome = match (&file.pick, file.picked()) {
        (Some(pick), None) => {
            problems.push(format!("The pick \"{pick}\" is not one of the ideas."));
            None
        }
        (Some(_), Some(idea)) => {
            if !idea.tests.pass_all() {
                problems.push(format!(
                    "The pick \"{}\" does not pass all five tests.",
                    idea.text
                ));
            }
            // Taken off the list by its words once it is built.
            if idea.source == Source::Person
                && !project.ideas.iter().any(|i| same_text(i, &idea.text))
            {
                problems.push(format!(
                    "The pick \"{}\" has the source \"person\" but is not one of the person's ideas, word for word.",
                    idea.text
                ));
            }
            let now = Now {
                goals: &project.goals,
                project_commit: commit,
                person_ideas: &project.ideas,
            };
            if let ComeBack::No(why) = may_come_back(&idea.text, ended, &now) {
                problems.push(format!(
                    "The pick \"{}\" ended before and must not be picked: {why}",
                    idea.text
                ));
            }
            if !goal_exists(&idea.goal) {
                problems.push(format!(
                    "The pick names the goal \"{}\", which is not one of the project's goals.",
                    idea.goal
                ));
            }
            for f in &idea.files {
                if guard::touches_off_limits(project, f) {
                    problems.push(format!("The pick touches {f}, which is off-limits."));
                }
            }
            let challenge = file
                .challenge
                .and_then(|n| Challenges::of_run(run_dir).get(n));
            match challenge {
                None => problems.push("No challenge of the pick is recorded.".into()),
                Some(c) if !c.settled() => {
                    problems.push("The pick's challenge has no answer yet.".into())
                }
                Some(c) if !about_the_pick(&c.request, idea) => problems.push(format!(
                    "Challenge {} is not about the pick: it asks \"{}\".",
                    c.number, c.request.question
                )),
                Some(c) if c.answer.is_some() && c.decision.is_none() => problems.push(format!(
                    "Challenge {} of the pick was answered but never decided.",
                    c.number
                )),
                Some(_) => {}
            }
            file.challenge.map(|challenge| Picked::Idea {
                idea: Box::new(idea.clone()),
                challenge,
                file: file.clone(),
            })
        }
        (None, _) => {
            let reason = file
                .nothing_worth_doing
                .as_deref()
                .map(str::trim)
                .unwrap_or("");
            if reason.is_empty() {
                problems.push("Nothing was picked and no reason is given.".into());
            }
            if let Some(passing) = file.ideas.iter().find(|i| i.tests.pass_all()) {
                problems.push(format!(
                    "\"{}\" passes every test, yet nothing was picked.",
                    passing.text
                ));
            }
            Some(Picked::Nothing {
                reason: reason.to_string(),
                file: file.clone(),
            })
        }
    };
    if matches!(outcome, Some(Picked::Idea { .. })) {
        match std::fs::read_to_string(copy.join(IDEA_MD)) {
            Err(_) => problems.push(format!("{IDEA_MD} is missing.")),
            Ok(note) => {
                let lower = note.to_lowercase();
                for heading in NOTE_HEADINGS {
                    if !lower.contains(&heading.to_lowercase()) {
                        problems.push(format!("{IDEA_MD} has no \"{heading}\" part."));
                    }
                }
            }
        }
    }
    match outcome {
        Some(picked) if problems.is_empty() => Ok(picked),
        _ => Err(problems),
    }
}

/// Whether a challenge was about picking `idea`: asked at the idea step, or
/// its pick or one of its options is the idea.
fn about_the_pick(request: &super::answers::ChallengeRequest, idea: &Idea) -> bool {
    request.step.trim().eq_ignore_ascii_case("idea")
        || same_text(&request.pick, &idea.text)
        || request.options.iter().any(|o| same_text(o, &idea.text))
}

/// The screen's words for a person's idea that serves no goal.
pub fn serves_no_goal(idea: &Idea) -> Option<&'static str> {
    (idea.source == Source::Person && idea.tests.serves_goal.as_ref().is_some_and(|t| !t.pass))
        .then_some("serves no goal yet")
}

/* -------------------------------------------------------- leftovers.json */

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Leftover {
    pub idea: String,
    pub goal: String,
    pub reason: String,
    pub run: u32,
    /// The idea it was cut from, for the rest of a cut idea.
    pub cut_from: Option<String>,
}

/// Why an idea ended, which decides whether it may come back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndedWhy {
    /// Rejected by the person as a wrong idea.
    RejectedWrongIdea,
    /// Rejected with no reason.
    RejectedNoReason,
    /// The run broke partway.
    Broke,
    /// It did not pass the five tests.
    DidNotPass,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedIdea {
    pub idea: String,
    pub why: EndedWhy,
    pub reason: String,
    pub run: u32,
    /// The goals when it ended, and the project's commit.
    #[serde(default)]
    pub goals: Vec<String>,
    #[serde(default)]
    pub project_commit: String,
}

/// A person's idea that lost, with why. It stays on their list.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PersonIdeaNote {
    pub idea: String,
    pub reason: String,
    pub run: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Leftovers {
    pub leftovers: Vec<Leftover>,
    pub ended: Vec<EndedIdea>,
    /// The latest reason each of the person's own ideas lost.
    pub person: Vec<PersonIdeaNote>,
}

impl Stored for Leftovers {
    const SCHEMA: u32 = 1;
}

pub fn leftovers_file(home: &Path, project: &str) -> PathBuf {
    home.join("projects").join(project).join("leftovers.json")
}

pub fn load_leftovers(home: &Path, project: &str) -> Result<Leftovers, String> {
    Ok(read_json(&leftovers_file(home, project))
        .map_err(|e| e.to_string())?
        .unwrap_or_default())
}

pub fn save_leftovers(home: &Path, project: &str, leftovers: &Leftovers) -> Result<(), String> {
    write_json(&leftovers_file(home, project), leftovers).map_err(|e| e.to_string())
}

impl Leftovers {
    fn keep(&mut self, leftover: Leftover) {
        self.leftovers
            .retain(|l| !same_text(&l.idea, &leftover.idea));
        self.leftovers.push(leftover);
    }

    fn person_note(&mut self, note: PersonIdeaNote) {
        self.person.retain(|p| !same_text(&p.idea, &note.idea));
        self.person.push(note);
    }

    /// How many runs of `idea` broke partway.
    pub fn times_broke(&self, idea: &str) -> usize {
        self.ended
            .iter()
            .filter(|e| e.why == EndedWhy::Broke && same_text(&e.idea, idea))
            .count()
    }

    /// Keep what the idea step left: good ideas that lost become leftovers,
    /// the person's ideas that lost get their reason, and ideas that failed
    /// the tests are listed as ended. A leftover that was picked or failed
    /// leaves the leftovers, one of the person's that was also kept there too.
    /// The person's own list is never changed.
    pub fn take_idea_step(&mut self, file: &IdeaFile, run: u32, goals: &[String], commit: &str) {
        let pick = file.pick.as_deref();
        for idea in &file.ideas {
            let picked = pick.is_some_and(|p| same_text(p, &idea.text));
            if picked {
                self.leftovers.retain(|l| !same_text(&l.idea, &idea.text));
                continue;
            }
            let reason = if idea.lost_because.trim().is_empty() {
                failed_tests(idea)
            } else {
                idea.lost_because.trim().to_string()
            };
            match idea.source {
                Source::Person => self.person_note(PersonIdeaNote {
                    idea: idea.text.clone(),
                    reason: serves_no_goal(idea)
                        .map(|s| format!("{s}: {reason}"))
                        .unwrap_or(reason),
                    run,
                }),
                Source::Agent | Source::Leftover if idea.tests.pass_all() => self.keep(Leftover {
                    idea: idea.text.clone(),
                    goal: idea.goal.clone(),
                    reason,
                    run,
                    cut_from: None,
                }),
                Source::Agent | Source::Leftover => {
                    self.leftovers.retain(|l| !same_text(&l.idea, &idea.text));
                    self.ended.push(EndedIdea {
                        idea: idea.text.clone(),
                        why: EndedWhy::DidNotPass,
                        reason,
                        run,
                        goals: goals.to_vec(),
                        project_commit: commit.to_string(),
                    });
                }
            }
        }
    }

    /// The rest of a cut idea becomes a leftover.
    pub fn keep_cut_rest(&mut self, rest: &str, goal: &str, idea: &str, run: u32) {
        self.keep(Leftover {
            idea: rest.trim().to_string(),
            goal: goal.to_string(),
            reason: format!("The rest of \"{idea}\", cut off so the run fits its phase limit."),
            run,
            cut_from: Some(idea.to_string()),
        });
    }

    /// Keep an idea as a leftover: the run that had it was cut off or put
    /// off, so it is weighed again later.
    pub fn keep_leftover(&mut self, leftover: Leftover) {
        self.keep(leftover);
    }

    /// The person said "Not now" to a built idea: it is weighed again, whatever
    /// ended it before that.
    pub fn weigh_again(&mut self, leftover: Leftover) {
        self.ended.retain(|e| !same_text(&e.idea, &leftover.idea));
        self.keep(leftover);
    }

    /// An idea ended for `why`.
    pub fn end_idea(&mut self, idea: EndedIdea) {
        self.ended.push(idea);
    }
}

fn failed_tests(idea: &Idea) -> String {
    let failed: Vec<String> = idea
        .tests
        .all()
        .iter()
        .filter_map(|(name, t)| match t {
            Some(t) if !t.pass => Some(format!("{name}: {}", t.why.trim())),
            _ => None,
        })
        .collect();
    if failed.is_empty() {
        "Another idea won.".to_string()
    } else {
        format!("It did not pass {}.", failed.join("; "))
    }
}

/// Take a leftover away, on the person's press.
pub fn delete(home: &Path, project: &str, idea: &str) -> Result<bool, String> {
    let mut leftovers = load_leftovers(home, project)?;
    let before = leftovers.leftovers.len();
    leftovers.leftovers.retain(|l| !same_text(&l.idea, idea));
    let gone = leftovers.leftovers.len() < before;
    if gone {
        save_leftovers(home, project, &leftovers)?;
    }
    Ok(gone)
}

/// Move a leftover to the person's own list of ideas, on their press.
pub fn move_to_my_ideas(home: &Path, project: &str, idea: &str) -> Result<bool, String> {
    let mut leftovers = load_leftovers(home, project)?;
    let Some(found) = leftovers
        .leftovers
        .iter()
        .find(|l| same_text(&l.idea, idea))
        .cloned()
    else {
        return Ok(false);
    };
    let file = project_file(home, project);
    let _held = saving();
    let mut settings: ProjectSettings = read_json(&file)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("{} is missing.", file.display()))?;
    if !settings.ideas.iter().any(|i| same_text(i, &found.idea)) {
        settings.ideas.push(found.idea.clone());
        write_json(&file, &settings).map_err(|e| e.to_string())?;
    }
    leftovers.leftovers.retain(|l| !same_text(&l.idea, idea));
    save_leftovers(home, project, &leftovers)?;
    Ok(true)
}

/// Take `idea` off the person's own list: a run built it, or they never want
/// it again.
pub fn use_up(home: &Path, project: &str, idea: &str) -> Result<(), String> {
    let file = project_file(home, project);
    let _held = saving();
    let settings: Option<ProjectSettings> = read_json(&file).map_err(|e| e.to_string())?;
    let Some(mut settings) = settings else {
        return Ok(());
    };
    let before = settings.ideas.len();
    settings.ideas.retain(|i| !same_text(i, idea));
    if settings.ideas.len() != before {
        write_json(&file, &settings).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The ideas that ended, newest last.
pub fn ended(home: &Path, project: &str) -> Result<Vec<EndedIdea>, String> {
    Ok(load_leftovers(home, project)?.ended)
}

/* --------------------------------------------------- may it come back? */

/// What the project looks like now, against which an ended idea is weighed.
#[derive(Clone, Debug, Default)]
pub struct Now<'a> {
    pub goals: &'a [String],
    pub project_commit: &'a str,
    /// The person's own list of ideas.
    pub person_ideas: &'a [String],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComeBack {
    /// It may be weighed again; the note says why, when it ended before.
    Yes(Option<String>),
    No(String),
}

/// Whether an idea that ended may be weighed again. Rejected as a wrong idea
/// or with no reason: never, unless the person puts it on their list again.
/// Broke partway: one more try from the beginning, with a note on why (after
/// the second it left their list, so there it was put back). Did
/// not pass the tests: only once the goals or the project changed, with the
/// reason written down.
pub fn may_come_back(idea: &str, log: &[EndedIdea], now: &Now) -> ComeBack {
    let entries: Vec<&EndedIdea> = log.iter().filter(|e| same_text(&e.idea, idea)).collect();
    let Some(last) = entries.last() else {
        return ComeBack::Yes(None);
    };
    let broke = entries.iter().filter(|e| e.why == EndedWhy::Broke).count();
    let untouched = last.why == EndedWhy::Broke && broke < 2;
    if !untouched && now.person_ideas.iter().any(|i| same_text(i, idea)) {
        return ComeBack::Yes(Some(format!(
            "It ended in run {}, and you put it back on your list.",
            last.run
        )));
    }
    match last.why {
        EndedWhy::RejectedWrongIdea => ComeBack::No(format!(
            "You rejected it as a wrong idea in run {}.",
            last.run
        )),
        EndedWhy::RejectedNoReason => ComeBack::No(format!("You rejected it in run {}.", last.run)),
        EndedWhy::Broke => {
            if broke >= 2 {
                ComeBack::No(format!("It broke partway twice, last in run {}.", last.run))
            } else {
                ComeBack::Yes(Some(format!(
                    "One more try from the beginning: it broke partway in run {} ({}).",
                    last.run,
                    last.reason.trim()
                )))
            }
        }
        EndedWhy::DidNotPass => {
            let goals_changed = last.goals.len() != now.goals.len()
                || !last
                    .goals
                    .iter()
                    .zip(now.goals)
                    .all(|(a, b)| same_text(a, b));
            let project_changed =
                !now.project_commit.is_empty() && last.project_commit != now.project_commit;
            if goals_changed || project_changed {
                let what = match (goals_changed, project_changed) {
                    (true, true) => "the goals and the project changed",
                    (true, false) => "the goals changed",
                    _ => "the project changed",
                };
                ComeBack::Yes(Some(format!(
                    "It did not pass the tests in run {} ({}); since then {what}.",
                    last.run,
                    last.reason.trim()
                )))
            } else {
                ComeBack::No(format!(
                    "It did not pass the tests in run {} and nothing has changed since.",
                    last.run
                ))
            }
        }
    }
}

/// After three runs in a row ended with nothing worth doing, the hint to
/// refresh the goals. `endings` are the project's runs, oldest first.
pub fn refresh_goals_hint(endings: &[Option<EndKind>]) -> Option<&'static str> {
    (endings.len() >= 3
        && endings[endings.len() - 3..]
            .iter()
            .all(|e| *e == Some(EndKind::NothingWorthDoing)))
    .then_some("The last three runs found nothing worth doing. Try new goals, or suggest some.")
}

/* --------------------------------------------------------- the prompt */

fn list(out: &mut String, title: &str, items: &[String]) {
    out.push_str(&format!("{title}\n"));
    if items.is_empty() {
        out.push_str("- none\n");
    }
    for item in items {
        out.push_str(&format!("- {item}\n"));
    }
    out.push('\n');
}

/// The idea step's own instructions: the goals, the person's ideas, the
/// leftovers, the ideas that ended, and the files to write.
pub fn idea_task(project: &ProjectSettings, leftovers: &Leftovers, commit: &str) -> String {
    let now = Now {
        goals: &project.goals,
        project_commit: commit,
        person_ideas: &project.ideas,
    };
    let mut out = String::new();
    list(
        &mut out,
        "The person's goals (every idea must serve one, named word for word):",
        &project.goals,
    );
    let ideas: Vec<String> = project
        .ideas
        .iter()
        .map(|idea| match may_come_back(idea, &leftovers.ended, &now) {
            ComeBack::Yes(Some(note)) => {
                // On a line of its own: the pick repeats the idea word for word.
                format!("{idea}\n  XSI's note, not part of the idea: {note} It skips the \"not in the log\" test.")
            }
            _ => idea.clone(),
        })
        .collect();
    list(&mut out, "The person's ideas (source \"person\"):", &ideas);
    let lefts: Vec<String> = leftovers
        .leftovers
        .iter()
        .map(|l| {
            format!(
                "{} (serves \"{}\"; kept in run {}: {})",
                l.idea, l.goal, l.run, l.reason
            )
        })
        .collect();
    list(
        &mut out,
        "Leftovers from earlier runs (source \"leftover\", no head start):",
        &lefts,
    );
    let mut closed = Vec::new();
    let mut again = Vec::new();
    let mut seen: Vec<&str> = Vec::new();
    for entry in leftovers.ended.iter().rev() {
        if seen.iter().any(|s| same_text(s, &entry.idea)) {
            continue;
        }
        seen.push(&entry.idea);
        match may_come_back(&entry.idea, &leftovers.ended, &now) {
            ComeBack::No(why) => closed.push(format!("{} ({why})", entry.idea)),
            ComeBack::Yes(Some(note))
                if !project.ideas.iter().any(|i| same_text(i, &entry.idea)) =>
            {
                again.push(format!("{} ({note})", entry.idea))
            }
            ComeBack::Yes(_) => {}
        }
    }
    list(
        &mut out,
        "Ideas that ended and must not be picked (they fail \"not in the log\"):",
        &closed,
    );
    if !again.is_empty() {
        list(
            &mut out,
            "Ideas that ended but may be weighed again:",
            &again,
        );
    }
    let off: Vec<String> = project.off_limits_files.clone();
    list(
        &mut out,
        "Off-limits files and folders (XSI checks these):",
        &off,
    );
    out.push_str(&format!(
        "The phase limit: {} phases. An idea bigger than that is cut to a first piece worth having by itself, or loses.\n\n",
        project.limits.phases
    ));
    out.push_str(&format!(
        "Write {IDEA_JSON} as one JSON object:
{{
  \"ideas\": [ three to five of {{
    \"text\": \"the idea in a sentence; one of the person's, word for word as listed\",
    \"source\": \"person\" | \"agent\" | \"leftover\",
    \"goal\": \"the goal it serves, word for word, or empty\",
    \"tests\": {{
      \"servesGoal\": {{ \"pass\": true, \"why\": \"...\" }},
      \"someoneNotices\": {{ \"pass\": true, \"why\": \"...\" }},
      \"canBeChecked\": {{ \"pass\": true, \"why\": \"...\" }},
      \"notInLog\": {{ \"pass\": true, \"why\": \"...\" }},
      \"nothingOffLimits\": {{ \"pass\": true, \"why\": \"...\" }}
    }},
    \"gain\": \"the gain for its size, in a few words\",
    \"files\": [\"the files and folders it would touch\"],
    \"lostBecause\": \"for an idea not picked: why it lost\",
    \"cutForLater\": \"for the pick: what was cut off for later, or empty\"
  }} ],
  \"pick\": \"the text of the picked idea, or null\",
  \"challenge\": the number of the pick's challenge, or null,
  \"nothingWorthDoing\": \"when nothing passes: why, else null\"
}}

Write {IDEA_MD}, the note Pathfinder starts from, with these parts in this order: {}. The idea in a sentence or two; the goal it serves; who notices and what they see; how the result is checked; what was cut off for later; the challenger's argument and your reply; one line on why each other idea lost.
",
        NOTE_HEADINGS.join(", ")
    ));
    out
}

/* ---------------------------------------------------------- suggestions */

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Suggestion {
    pub text: String,
    pub why: String,
    pub kind: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Suggest {
    Goals,
    Ideas,
}

/// The kinds a suggestion is spread across.
pub const KINDS: [&str; 8] = [
    "Features", "Fixes", "Speed", "Tests", "Looks", "Docs", "Safety", "Cleanup",
];
/// How many suggestions one press asks for.
pub const SUGGEST_COUNT: usize = 10;
/// The longest hint kept, in characters. The window's box stops there too.
pub const MAX_HINT: usize = 200;
/// The longest kind label kept.
const MAX_KIND: usize = 24;

/// A hint as the prompt carries it: one line, no quotes or control characters
/// that would end it early, and cut to its longest.
fn clean_hint(hint: &str) -> String {
    let plain: String = hint
        .chars()
        .map(|c| if c.is_control() || c == '"' { ' ' } else { c })
        .collect();
    let line = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = line.chars().take(MAX_HINT).collect();
    cut.trim_end().to_string()
}

/// The read-only agent's prompt for suggestions. A `hint` is the theme every
/// suggestion follows, in place of the spread across kinds; empty, the prompt
/// says nothing of it.
pub fn suggest_prompt(
    what: Suggest,
    project: &ProjectSettings,
    shown: &[Suggestion],
    hint: &str,
    done: &str,
) -> String {
    let (thing, about) = match what {
        Suggest::Goals => (
            "goals",
            "A goal is a direction that stays, such as \"Make the first run easier for newcomers\". Suggest goals the project's own files point to, and none that is already listed.",
        ),
        Suggest::Ideas => (
            "ideas",
            "An idea is one thing to build that serves one of the goals. Suggest ideas that someone would notice and whose result can be checked, none already listed, and none from GitHub issues or any other outside list.",
        ),
    };
    let hint = clean_hint(hint);
    let spread = if hint.is_empty() {
        "spread across at least four of these kinds"
    } else {
        "each of one of these kinds"
    };
    let mut out = format!(
        "Read the project in this folder and suggest {SUGGEST_COUNT} {thing} for it, {spread}: {}. If none of the eight fits, name a kind of your own. Give each one a short sentence of reason. Only read: do not change any file.

{about}

",
        KINDS.join(", ")
    );
    if !hint.is_empty() {
        out.push_str(&format!(
            "The person gave this hint for what to suggest: \"{hint}\". Take it as the theme, read broadly, and make every suggestion fit it. It only steers what you suggest: everything else asked here still holds.\n\n"
        ));
    }
    list(&mut out, "The goals:", &project.goals);
    list(&mut out, "The ideas already listed:", &project.ideas);
    if !shown.is_empty() {
        let texts: Vec<String> = shown.iter().map(|s| s.text.clone()).collect();
        list(
            &mut out,
            "Already suggested, do not suggest these again:",
            &texts,
        );
        let mut kinds: Vec<String> = Vec::new();
        for kind in shown
            .iter()
            .map(|s| s.kind.trim())
            .filter(|k| !k.is_empty())
        {
            if !kinds.iter().any(|k| k.eq_ignore_ascii_case(kind)) {
                kinds.push(kind.to_string());
            }
        }
        if !kinds.is_empty() && hint.is_empty() {
            out.push_str(&format!(
                "Kinds already shown, prefer the others: {}

",
                kinds.join(", ")
            ));
        }
    }
    out.push_str(&format!(
        "Answer by running this command by itself, once, as the last thing you do, with your answer as its reason:
{done}
The reason holds each suggestion as SUGGEST: <the {}> KIND: <one of the eight, or a name of your own> WHY: <one short sentence>, one after another. {}
",
        match what {
            Suggest::Goals => "goal",
            Suggest::Ideas => "idea",
        },
        super::PLAIN_REASON
    ));
    out
}

/// The suggestions in an answer, at most ten: those with a kind first, in
/// the order given, then those without. A repeat of one already shown, or of
/// an earlier one in the answer, is dropped.
pub fn parse_suggestions(text: &str, shown: &[Suggestion]) -> Option<Vec<Suggestion>> {
    let parts = super::labeled_parts(text, &["suggest", "kind", "why"]);
    if !parts.iter().any(|p| p.label == "suggest") {
        return None;
    }
    let mut found: Vec<Suggestion> = Vec::new();
    for part in parts {
        match part.label.as_str() {
            "suggest" if !part.value.is_empty() => {
                let repeat = shown
                    .iter()
                    .chain(found.iter())
                    .any(|s| same_text(&s.text, &part.value));
                if !repeat {
                    found.push(Suggestion {
                        text: part.value,
                        ..Suggestion::default()
                    });
                }
            }
            "kind" => {
                if let Some(last) = found.last_mut().filter(|l| l.kind.is_empty()) {
                    last.kind = part.value.chars().take(MAX_KIND).collect::<String>();
                    last.kind = last.kind.trim().to_string();
                }
            }
            "why" => {
                if let Some(last) = found.last_mut().filter(|l| l.why.is_empty()) {
                    last.why = part.value;
                }
            }
            _ => {}
        }
    }
    let (mut labeled, plain): (Vec<_>, Vec<_>) =
        found.into_iter().partition(|s| !s.kind.is_empty());
    labeled.extend(plain);
    labeled.truncate(SUGGEST_COUNT);
    Some(labeled)
}

/// Ask a read-only agent for suggestions. Nothing is saved: the person ticks
/// what they want, and only that is added. No run and no log entry.
pub fn suggest(
    what: Suggest,
    project: &ProjectSettings,
    shown: &[Suggestion],
    hint: &str,
    agent: &dyn StepAgent,
    folder: &Path,
) -> Result<Vec<Suggestion>, String> {
    let done = crate::agent_runner::done_command(&agent.tool());
    let job = StepJob {
        step: None,
        name: match what {
            Suggest::Goals => "suggest-goals".into(),
            Suggest::Ideas => "suggest-ideas".into(),
        },
        prompt: suggest_prompt(what, project, shown, hint, &done),
        folder: folder.to_path_buf(),
        read_only: true,
        helper: true,
        strength: project.strengths.idea,
        limit: SUGGEST_LIMIT,
    };
    let end = agent.run(&job);
    match end.outcome {
        Outcome::Done => end
            .said
            .as_deref()
            .and_then(|said| parse_suggestions(said, shown))
            .ok_or_else(|| "The suggestions could not be read.".to_string()),
        Outcome::Failed(why) => Err(why),
        Outcome::Stopped if agent.halted() => Err("Canceled".to_string()),
        other => Err(format!("No suggestions came back: {other:?}")),
    }
}

/// Where the idea step writes, in the copy.
pub fn idea_folder(copy: &Path) -> PathBuf {
    copy.join(XSI_SPEC_DIR)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test(pass: bool) -> Option<Test> {
        Some(Test {
            pass,
            why: "because".into(),
        })
    }

    fn idea(text: &str, source: Source, goal: &str, pass: bool) -> Idea {
        Idea {
            text: text.into(),
            source,
            goal: goal.into(),
            tests: Tests {
                serves_goal: test(pass),
                someone_notices: test(true),
                can_be_checked: test(true),
                not_in_log: test(true),
                nothing_off_limits: test(true),
            },
            gain: "big".into(),
            files: vec!["src/share.js".into()],
            lost_because: String::new(),
            cut_for_later: String::new(),
        }
    }

    #[test]
    fn may_come_back_follows_why_it_ended() {
        let goals = vec!["Share notes".to_string()];
        let ended = |why, run| EndedIdea {
            idea: "Share notes by link".into(),
            why,
            reason: "a reason".into(),
            run,
            goals: goals.clone(),
            project_commit: "aaa".into(),
        };
        let now = Now {
            goals: &goals,
            project_commit: "aaa",
            person_ideas: &[],
        };
        assert_eq!(
            may_come_back("Share notes by link", &[], &now),
            ComeBack::Yes(None)
        );
        for why in [EndedWhy::RejectedWrongIdea, EndedWhy::RejectedNoReason] {
            assert!(matches!(
                may_come_back("share notes by link.", &[ended(why, 2)], &now),
                ComeBack::No(_)
            ));
        }
        // Put back on the person's list: it may come back.
        let mine = vec!["Share notes by link".to_string()];
        let back = Now {
            person_ideas: &mine,
            ..now.clone()
        };
        assert!(matches!(
            may_come_back(
                "Share notes by link",
                &[ended(EndedWhy::RejectedWrongIdea, 2)],
                &back
            ),
            ComeBack::Yes(Some(_))
        ));
        // Broke once: one more try, with a note; twice: no.
        match may_come_back("Share notes by link", &[ended(EndedWhy::Broke, 3)], &now) {
            ComeBack::Yes(Some(note)) => assert!(note.contains("run 3"), "{note}"),
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            may_come_back(
                "Share notes by link",
                &[ended(EndedWhy::Broke, 3), ended(EndedWhy::Broke, 4)],
                &now
            ),
            ComeBack::No(_)
        ));
        // On the list all along, never put back: the same one more try. It
        // left the list with its second break, so there it was put back.
        match may_come_back("Share notes by link", &[ended(EndedWhy::Broke, 3)], &back) {
            ComeBack::Yes(Some(note)) => assert!(note.contains("One more try"), "{note}"),
            other => panic!("{other:?}"),
        }
        match may_come_back(
            "Share notes by link",
            &[ended(EndedWhy::Broke, 3), ended(EndedWhy::Broke, 4)],
            &back,
        ) {
            ComeBack::Yes(Some(note)) => assert!(note.contains("you put it back"), "{note}"),
            other => panic!("{other:?}"),
        }
        // Did not pass: only after a change, with the reason.
        assert!(matches!(
            may_come_back(
                "Share notes by link",
                &[ended(EndedWhy::DidNotPass, 5)],
                &now
            ),
            ComeBack::No(_)
        ));
        let moved = Now {
            project_commit: "bbb",
            ..now.clone()
        };
        match may_come_back(
            "Share notes by link",
            &[ended(EndedWhy::DidNotPass, 5)],
            &moved,
        ) {
            ComeBack::Yes(Some(note)) => assert!(note.contains("the project changed"), "{note}"),
            other => panic!("{other:?}"),
        }
        let more = vec!["Share notes".to_string(), "Faster start".to_string()];
        let new_goals = Now {
            goals: &more,
            ..now.clone()
        };
        match may_come_back(
            "Share notes by link",
            &[ended(EndedWhy::DidNotPass, 5)],
            &new_goals,
        ) {
            ComeBack::Yes(Some(note)) => assert!(note.contains("the goals changed"), "{note}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_hint_comes_after_three_runs_with_nothing_worth_doing() {
        let n = Some(EndKind::NothingWorthDoing);
        assert!(refresh_goals_hint(&[n, n]).is_none());
        assert!(refresh_goals_hint(&[n, n, n]).is_some());
        assert!(refresh_goals_hint(&[n, n, Some(EndKind::BrokePartway)]).is_none());
        assert!(refresh_goals_hint(&[None, n, n, n]).is_some());
    }

    #[test]
    fn the_idea_step_fills_the_leftovers_and_leaves_the_persons_list_alone() {
        let goals = vec!["Share notes".to_string()];
        let mut lost_good = idea("Export to CSV", Source::Agent, "Share notes", true);
        lost_good.lost_because = "smaller gain".into();
        let file = IdeaFile {
            ideas: vec![
                idea("Share by link", Source::Leftover, "Share notes", true),
                lost_good,
                idea("Random jokes", Source::Person, "", false),
                idea("Dark mode", Source::Agent, "", false),
            ],
            pick: Some("Share by link".into()),
            challenge: Some(1),
            nothing_worth_doing: None,
        };
        let mut leftovers = Leftovers {
            leftovers: vec![Leftover {
                idea: "Share by link".into(),
                goal: "Share notes".into(),
                reason: "lost before".into(),
                run: 1,
                cut_from: None,
            }],
            ..Leftovers::default()
        };
        leftovers.take_idea_step(&file, 2, &goals, "aaa");
        assert_eq!(leftovers.leftovers.len(), 1);
        assert_eq!(leftovers.leftovers[0].idea, "Export to CSV");
        assert_eq!(leftovers.leftovers[0].reason, "smaller gain");
        assert_eq!(leftovers.person.len(), 1);
        assert!(leftovers.person[0].reason.starts_with("serves no goal yet"));
        assert_eq!(leftovers.ended.len(), 1);
        assert_eq!(leftovers.ended[0].idea, "Dark mode");
        assert_eq!(leftovers.ended[0].why, EndedWhy::DidNotPass);
        assert_eq!(leftovers.ended[0].project_commit, "aaa");
        // Kept as a leftover and on the person's list too: picked from the
        // list, it leaves the leftovers all the same.
        let mut kept = Leftovers {
            leftovers: vec![Leftover {
                idea: "Share by link".into(),
                goal: "Share notes".into(),
                reason: "stopped".into(),
                run: 1,
                cut_from: None,
            }],
            ..Leftovers::default()
        };
        let mut from_list = file.clone();
        from_list.ideas[0].source = Source::Person;
        kept.take_idea_step(&from_list, 2, &goals, "aaa");
        assert!(kept.leftovers.iter().all(|l| l.idea != "Share by link"));
        leftovers.keep_cut_rest("Share with groups", "Share notes", "Share by link", 2);
        assert_eq!(
            leftovers.leftovers[1].cut_from.as_deref(),
            Some("Share by link")
        );
    }

    #[test]
    fn delete_and_move_to_my_ideas_act_on_a_press() {
        let home = std::env::temp_dir().join(format!("xsi leftovers {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        crate::settings::save_project(
            &home,
            "p",
            &ProjectSettings {
                ideas: vec!["Mine".into()],
                ..ProjectSettings::default()
            },
        )
        .unwrap();
        let mut leftovers = Leftovers::default();
        for text in ["One", "Two"] {
            leftovers.keep(Leftover {
                idea: text.into(),
                goal: "g".into(),
                reason: "r".into(),
                run: 1,
                cut_from: None,
            });
        }
        save_leftovers(&home, "p", &leftovers).unwrap();
        assert!(delete(&home, "p", "one").unwrap());
        assert!(!delete(&home, "p", "one").unwrap());
        assert!(move_to_my_ideas(&home, "p", "Two").unwrap());
        assert!(!move_to_my_ideas(&home, "p", "Two").unwrap());
        assert!(load_leftovers(&home, "p").unwrap().leftovers.is_empty());
        let settings: ProjectSettings = read_json(&project_file(&home, "p")).unwrap().unwrap();
        assert_eq!(settings.ideas, vec!["Mine".to_string(), "Two".to_string()]);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_task_lists_what_the_agent_weighs() {
        let project = ProjectSettings {
            goals: vec!["Share notes".into()],
            ideas: vec!["Random jokes".into(), "Old idea".into()],
            off_limits_files: vec!["secret/".into()],
            ..ProjectSettings::default()
        };
        let leftovers = Leftovers {
            leftovers: vec![Leftover {
                idea: "Export".into(),
                goal: "Share notes".into(),
                reason: "smaller".into(),
                run: 1,
                cut_from: None,
            }],
            ended: vec![
                EndedIdea {
                    idea: "Wrong one".into(),
                    why: EndedWhy::RejectedWrongIdea,
                    reason: "".into(),
                    run: 1,
                    goals: vec![],
                    project_commit: String::new(),
                },
                EndedIdea {
                    idea: "Old idea".into(),
                    why: EndedWhy::RejectedNoReason,
                    reason: "".into(),
                    run: 2,
                    goals: vec![],
                    project_commit: String::new(),
                },
            ],
            person: vec![],
        };
        let task = idea_task(&project, &leftovers, "aaa");
        for part in [
            "- Share notes",
            "- Random jokes",
            // The idea alone on its line, as the pick must repeat it.
            "- Old idea\n  XSI's note, not part of the idea: It ended in run 2, and you put it back on your list. It skips",
            "Export (serves \"Share notes\"",
            "Wrong one (You rejected it as a wrong idea in run 1.)",
            "- secret/",
            "The phase limit: 10 phases.",
            IDEA_JSON,
            "## Why the others lost",
        ] {
            assert!(task.contains(part), "the task lacks {part}:\n{task}");
        }
        assert!(!task.to_lowercase().contains("github issues are"));
    }

    fn sg(text: &str, kind: &str) -> Suggestion {
        Suggestion {
            text: text.into(),
            kind: kind.into(),
            ..Suggestion::default()
        }
    }

    #[test]
    fn suggestions_are_read_from_the_answer() {
        let mut answer = String::new();
        for n in 1..=12 {
            answer.push_str(&format!("SUGGEST: Idea {n} KIND: Tests WHY: reason {n} "));
        }
        let found = parse_suggestions(&answer, &[]).unwrap();
        assert_eq!(found.len(), SUGGEST_COUNT);
        assert_eq!(found[0].text, "Idea 1");
        assert_eq!(found[0].kind, "Tests");
        assert_eq!(found[0].why, "reason 1");

        // A missing kind stays empty and sorts last, whatever its place.
        let found = parse_suggestions(
            "SUGGEST: A WHY: x SUGGEST: B KIND: Docs WHY: y SUGGEST: C KIND: Speed",
            &[],
        )
        .unwrap();
        let order: Vec<(&str, &str)> = found
            .iter()
            .map(|s| (s.text.as_str(), s.kind.as_str()))
            .collect();
        assert_eq!(order, vec![("B", "Docs"), ("C", "Speed"), ("A", "")]);

        // A repeat of what was shown, or of an earlier one, is dropped.
        let found = parse_suggestions(
            "SUGGEST: Old one. KIND: Fixes SUGGEST: New KIND: Fixes SUGGEST: new KIND: Looks",
            &[sg("old one", "Fixes")],
        )
        .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].text, "New");

        // A long kind is cut.
        let long = "K".repeat(40);
        let found = parse_suggestions(&format!("SUGGEST: A KIND: {long} WHY: x"), &[]).unwrap();
        assert_eq!(found[0].kind.chars().count(), 24);

        assert!(parse_suggestions("nothing", &[]).is_none());
    }

    #[test]
    fn the_suggest_prompt_asks_for_ten_and_lists_what_was_shown() {
        let project = ProjectSettings::default();
        let first = suggest_prompt(Suggest::Goals, &project, &[], "", "DONE");
        for part in [
            "suggest 10 goals",
            "at least four of these kinds",
            "Features, Fixes, Speed, Tests, Looks, Docs, Safety, Cleanup",
            "a kind of your own",
            "KIND: <one of the eight, or a name of your own> WHY: <one short sentence>",
            "Only read: do not change any file.",
        ] {
            assert!(
                first.contains(part),
                "the prompt lacks {part}:
{first}"
            );
        }
        assert!(!first.contains("Already suggested"));
        assert!(!first.contains("Kinds already shown"));

        let shown = [sg("Make setup quicker", "Speed"), sg("No kind here", "")];
        let again = suggest_prompt(Suggest::Ideas, &project, &shown, "", "DONE");
        assert!(again.contains(
            "Already suggested, do not suggest these again:
- Make setup quicker
- No kind here"
        ));
        assert!(again.contains("Kinds already shown, prefer the others: Speed"));
    }

    #[test]
    fn a_hint_steers_the_suggest_prompt_and_an_empty_one_changes_nothing() {
        let project = ProjectSettings::default();
        let shown = [sg("Make setup quicker", "Speed")];
        for what in [Suggest::Goals, Suggest::Ideas] {
            let plain = suggest_prompt(what, &project, &shown, "", "DONE");
            assert!(!plain.contains("hint"), "{plain}");
            assert_eq!(
                plain,
                suggest_prompt(what, &project, &shown, " \n ", "DONE")
            );

            let hinted = suggest_prompt(what, &project, &shown, "  screen\n readers ", "DONE");
            assert!(
                hinted.contains("this hint for what to suggest: \"screen readers\""),
                "{hinted}"
            );
            // Quotes in a hint cannot end its quoted place early.
            let quoted = suggest_prompt(what, &project, &shown, "\"dark\" mode", "DONE");
            assert!(quoted.contains("suggest: \"dark mode\"."), "{quoted}");
            // The spread across kinds would work against a narrow hint.
            assert!(!hinted.contains("at least four of these kinds"));
            assert!(!hinted.contains("prefer the others"));
            assert!(hinted.contains("Features, Fixes, Speed"));
            assert!(hinted.contains("- Make setup quicker"));
        }
        let long = suggest_prompt(Suggest::Goals, &project, &[], &"é".repeat(500), "DONE");
        assert_eq!(long.matches('é').count(), MAX_HINT);
    }

    #[test]
    fn the_suggest_prompt_names_no_agent() {
        const AGENT_NAMES: [&str; 12] = [
            "claude",
            "codex",
            "devin",
            "copilot",
            "opencode",
            "gemini",
            "cursor",
            "opus",
            "sonnet",
            "haiku",
            "gpt",
            "anthropic",
        ];
        let project = ProjectSettings::default();
        let shown = [sg("A", "Speed")];
        for what in [Suggest::Goals, Suggest::Ideas] {
            let text =
                suggest_prompt(what, &project, &shown, "speed", "node tool done").to_lowercase();
            for name in AGENT_NAMES {
                assert!(!text.contains(name), "the prompt names {name}");
            }
        }
    }
}
