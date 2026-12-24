//! The challenger and the list of answers. An agent's `xsi.mjs ask` reaches
//! the door; XSI starts a fresh, read-only copy of the same agent at the
//! challenger's strength with the trial's prompt, and hands back its argument,
//! how strong it is and the better option, under a number counted through the
//! whole run. `xsi.mjs decide` records the outcome once. Both sides are saved
//! in `challenges/<number>.json` in the run's folder. The agent's `ANSWERS.md`
//! is then joined with those records into the run's `answers.md`, in the order
//! the person judges it.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use plan2code_app_lib::loop_driver::Strength;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::record::MarkRecord;
use super::steps::{StepAgent, StepEnd, StepJob};
use super::XSI_SPEC_DIR;
use crate::agent_runner::Outcome;
use crate::door::{Call, Caller, Door, Request};

/// The most one try of a challenge may take. Two tries fit in the ten
/// minutes `xsi.mjs ask` waits.
pub const TRY_LIMIT: Duration = Duration::from_secs(4 * 60);
/// The longest argument kept.
const MAX_TEXT: usize = 4000;

/* ------------------------------------------------------------ the records */

/// What an agent's choice file holds.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChallengeRequest {
    pub step: String,
    pub question: String,
    pub options: Vec<String>,
    pub pick: String,
    pub reasons: String,
    pub mark: String,
}

impl ChallengeRequest {
    /// From a posted choice file: every key present and filled. `reasons` and
    /// `options` may be a list or a line.
    pub fn from_value(body: &Value) -> Result<ChallengeRequest, String> {
        let text = |key: &str| -> String {
            match body.get(key) {
                Some(Value::String(s)) => s.trim().to_string(),
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::trim))
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("; "),
                _ => String::new(),
            }
        };
        let options: Vec<String> = match body.get("options") {
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect(),
            Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
            _ => Vec::new(),
        };
        let request = ChallengeRequest {
            step: text("step"),
            question: text("question"),
            options,
            pick: text("pick"),
            reasons: text("reasons"),
            mark: text("mark"),
        };
        let missing: Vec<&str> = [
            ("step", request.step.is_empty()),
            ("question", request.question.is_empty()),
            ("options", request.options.is_empty()),
            ("pick", request.pick.is_empty()),
            ("reasons", request.reasons.is_empty()),
            ("mark", request.mark.is_empty()),
        ]
        .into_iter()
        .filter_map(|(key, empty)| empty.then_some(key))
        .collect();
        if missing.is_empty() {
            Ok(request)
        } else {
            Err(format!(
                "The choice file needs {}.",
                missing
                    .iter()
                    .map(|k| format!("\"{k}\""))
                    .collect::<Vec<_>>()
                    .join(", ")
            ))
        }
    }
}

/// How strong the challenger found its case.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Weight {
    Strong,
    Some,
    None,
}

impl Weight {
    pub fn word(self) -> &'static str {
        match self {
            Weight::Strong => "strong",
            Weight::Some => "some",
            Weight::None => "none",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChallengeAnswer {
    pub strength: Weight,
    pub argument: String,
    pub better: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Kept,
    Changed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub outcome: Verdict,
    pub answer: String,
    pub why: String,
}

/// `challenges/<number>.json`: both sides of one challenge.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChallengeRecord {
    pub number: u32,
    pub request: ChallengeRequest,
    pub answer: Option<ChallengeAnswer>,
    pub tries: u32,
    /// No answer after two tries: the row says "not challenged".
    pub not_challenged: bool,
    /// Why each try that failed did.
    pub errors: Vec<String>,
    pub decision: Option<Decision>,
}

impl ChallengeRecord {
    /// Finished: answered, or given up on.
    pub fn settled(&self) -> bool {
        self.answer.is_some() || self.not_challenged
    }
}

/// The run's `challenges/` folder.
#[derive(Clone, Debug)]
pub struct Challenges {
    pub dir: PathBuf,
}

fn same_question(a: &str, b: &str) -> bool {
    let fold = |s: &str| {
        s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    };
    fold(a) == fold(b)
}

impl Challenges {
    pub fn of_run(run_dir: &Path) -> Challenges {
        Challenges {
            dir: run_dir.join("challenges"),
        }
    }

    fn file(&self, number: u32) -> PathBuf {
        self.dir.join(format!("{number}.json"))
    }

    pub fn get(&self, number: u32) -> Option<ChallengeRecord> {
        let text = std::fs::read_to_string(self.file(number)).ok()?;
        serde_json::from_str(&text).ok()
    }

    /// Every record, by number.
    pub fn all(&self) -> BTreeMap<u32, ChallengeRecord> {
        let mut found = BTreeMap::new();
        for entry in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(number) = name
                .strip_suffix(".json")
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            if let Some(record) = self.get(number) {
                found.insert(number, record);
            }
        }
        found
    }

    pub fn save(&self, record: &ChallengeRecord) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let file = self.file(record.number);
        let temp = self.dir.join(format!("{}.json.tmp", record.number));
        let text = serde_json::to_string_pretty(record).map_err(|e| e.to_string())?;
        std::fs::write(&temp, text).map_err(|e| e.to_string())?;
        std::fs::rename(&temp, &file).map_err(|e| e.to_string())
    }

    /// The record of an earlier ask of the same question, finished or not.
    pub fn find(&self, question: &str) -> Option<ChallengeRecord> {
        self.all()
            .into_values()
            .find(|r| same_question(&r.request.question, question))
    }

    fn next_number(&self) -> u32 {
        self.all().keys().max().copied().unwrap_or(0) + 1
    }
}

/* --------------------------------------------------------- the challenger */

/// The trial's challenger prompt, with the way to answer added.
pub fn challenger_prompt(request: &ChallengeRequest, done: &str) -> String {
    let choice = serde_json::to_string_pretty(request).unwrap_or_default();
    let plain = super::PLAIN_REASON;
    format!(
        "You are a challenger. Another agent is working alone on the project in this folder and is about to make a choice. Your only job is to argue against its pick, as strongly as the facts allow. You do not decide and you change nothing: only read.

Read AGENTS.md and whatever files bear on the choice before you argue. Use only true points, and name the file or fact behind each one. Never repeat a point the agent already weighed. If the pick is right and you find nothing serious against it, say exactly that instead of inventing a weakness.

The choice:
{choice}

Answer in at most 200 words by running this command by itself, with your answer as its reason:
{done}
The reason holds three labeled parts in this order:
STRENGTH: strong, some or none ARGUMENT: the case against the pick BETTER: the option you would argue for instead, and why, or none
{plain}
Run the command once, as the last thing you do."
    )
}

/// The challenger's answer from its `done` reason.
pub fn parse_answer(text: &str) -> Option<ChallengeAnswer> {
    let parts = super::labeled_parts(text, &["strength", "argument", "better"]);
    let part = |label: &str| -> String {
        parts
            .iter()
            .find(|p| p.label == label)
            .map(|p| {
                p.value
                    .trim_matches(|c: char| c == '|' || c.is_whitespace())
                    .chars()
                    .take(MAX_TEXT)
                    .collect()
            })
            .unwrap_or_default()
    };
    let strength = part("strength").to_lowercase();
    let strength = if strength.starts_with("strong") {
        Weight::Strong
    } else if strength.starts_with("some") {
        Weight::Some
    } else if strength.starts_with("none") {
        Weight::None
    } else {
        return None;
    };
    let argument = part("argument");
    if argument.is_empty() {
        return None;
    }
    let better = part("better");
    Some(ChallengeAnswer {
        strength,
        argument,
        better: if better.is_empty() {
            "none".into()
        } else {
            better
        },
    })
}

/// Where a run's challenges happen: its folder, the copy the challenger
/// reads, the agent and the challenger's strength.
pub struct AskPlace {
    pub run_dir: PathBuf,
    pub folder: PathBuf,
    pub agent: Arc<dyn StepAgent>,
    pub strength: Strength,
    pub try_limit: Duration,
}

/// What `ask` answers, for the door and for XSI's own calls.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AskReply {
    pub number: u32,
    pub answer: Option<ChallengeAnswer>,
}

impl AskReply {
    /// What `xsi.mjs ask` prints.
    pub fn line(&self, tool: &Path) -> String {
        let decide = format!(
            "node \"{}\" decide {} <kept|changed> \"<final answer>\" \"<why, answering the argument>\"",
            super::shown(tool),
            self.number
        );
        match &self.answer {
            Some(a) => format!(
                "Challenge {} ({})\n\n{}\n\nBetter: {}\n\nWeigh it, then record your decision once with:\n{decide}\nand add \"challenge {}\" to the row's Check this cell.",
                self.number,
                a.strength.word(),
                a.argument,
                a.better,
                self.number
            ),
            None => format!(
                "Challenge {} could not be had: not challenged. Carry on with your own pick and write \"not challenged\" in the row's Check this cell.",
                self.number
            ),
        }
    }

    pub fn to_json(&self, tool: &Path) -> Value {
        json!({
            "ok": true,
            "number": self.number,
            "challenged": self.answer.is_some(),
            "strength": self.answer.as_ref().map(|a| a.strength.word()),
            "argument": self.answer.as_ref().map(|a| a.argument.clone()),
            "better": self.answer.as_ref().map(|a| a.better.clone()),
            "line": self.line(tool),
        })
    }
}

/// Challenge `request`: a question asked before (by a step that was cut off)
/// is found again and reused; one with no answer yet is tried again under its
/// own number. No answer: once more, then "not challenged".
pub fn ask(place: &AskPlace, request: ChallengeRequest) -> Result<AskReply, String> {
    let question = request.question.clone();
    match challenge(place, request) {
        Ok(reply) => Ok(reply),
        Err(NotAsked::Error(why)) => Err(why),
        Err(NotAsked::Halted) => Err("The run was stopped.".into()),
        // The agent that asked is at work and cannot wait for the limit's end.
        Err(NotAsked::AtLimit(_)) => {
            let challenges = Challenges::of_run(&place.run_dir);
            let mut record = challenges.find(&question).ok_or("its record is gone")?;
            record.not_challenged = true;
            challenges.save(&record)?;
            Ok(AskReply {
                number: record.number,
                answer: None,
            })
        }
    }
}

/// Why a challenge came to no end: it is asked again, under its own number,
/// when the run carries on.
#[derive(Debug)]
pub enum NotAsked {
    /// The run was stopped.
    Halted,
    /// The challenger's agent is at its usage limit: how its start ended.
    AtLimit(Box<StepEnd>),
    Error(String),
}

impl From<String> for NotAsked {
    fn from(why: String) -> NotAsked {
        NotAsked::Error(why)
    }
}

/// [`ask`] for XSI's own challenges, which can wait: a stop or a usage limit
/// settles nothing.
pub fn challenge(place: &AskPlace, request: ChallengeRequest) -> Result<AskReply, NotAsked> {
    let challenges = Challenges::of_run(&place.run_dir);
    let mut record = match challenges.find(&request.question) {
        Some(found) if found.settled() => {
            return Ok(AskReply {
                number: found.number,
                answer: found.answer,
            })
        }
        Some(found) => ChallengeRecord {
            request,
            tries: 0,
            errors: Vec::new(),
            ..found
        },
        None => ChallengeRecord {
            number: challenges.next_number(),
            request,
            ..ChallengeRecord::default()
        },
    };
    // Saved before the challenger starts, so a cut-off step finds it.
    challenges.save(&record)?;
    let done = crate::agent_runner::done_command(&place.agent.tool());
    let prompt = challenger_prompt(&record.request, &done);
    while record.tries < 2 && record.answer.is_none() {
        if place.agent.halted() {
            return Err(NotAsked::Halted);
        }
        record.tries += 1;
        let name = format!("challenge-{}-{}", record.number, record.tries);
        // The challenger reads a snapshot of the copy, never the copy itself:
        // its read-only guard puts back whatever changes where it runs, and
        // the step that asked is still at work in the copy.
        let work = challenges
            .dir
            .join(format!("work-{}-{}", record.number, record.tries));
        let folder = match snapshot(&place.folder, &work) {
            Ok(folder) => folder,
            Err(why) => {
                record.errors.push(format!(
                    "The copy could not be read for the challenger: {why}"
                ));
                challenges.save(&record)?;
                continue;
            }
        };
        let job = StepJob {
            step: None,
            name,
            prompt: prompt.clone(),
            folder,
            read_only: true,
            helper: true,
            strength: place.strength,
            limit: place.try_limit,
        };
        let end = place.agent.run(&job);
        drop_snapshot(&place.folder, &work);
        if place.agent.halted() {
            return Err(NotAsked::Halted);
        }
        if matches!(end.outcome, Outcome::AtLimit { .. }) {
            record.errors.push(format!("{:?}", end.outcome));
            challenges.save(&record)?;
            return Err(NotAsked::AtLimit(Box::new(end)));
        }
        match (&end.outcome, end.said.as_deref().and_then(parse_answer)) {
            (Outcome::Done, Some(answer)) => record.answer = Some(answer),
            (Outcome::Done, None) => record
                .errors
                .push("The challenger's answer could not be read.".into()),
            (other, _) => record.errors.push(format!("{other:?}")),
        }
        challenges.save(&record)?;
    }
    if record.answer.is_none() {
        record.not_challenged = true;
        challenges.save(&record)?;
    }
    Ok(AskReply {
        number: record.number,
        answer: record.answer,
    })
}

/// A detached worktree at `work` holding the copy's files as they are now,
/// changes not yet committed and new files included.
pub fn snapshot(copy: &Path, work: &Path) -> Result<PathBuf, String> {
    let tree = crate::agent_runner::files_tree(copy)?;
    let options = crate::project_copy::identity(crate::git::Options::default());
    let commit = crate::git::text_with(
        copy,
        &["commit-tree", &tree, "-m", "XSI: what the challenger reads"],
        &options,
    )
    .map_err(|e| e.to_string())?;
    drop_snapshot(copy, work);
    if let Some(parent) = work.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let path = work.to_string_lossy().into_owned();
    crate::git::fill(copy, &["worktree", "add", "-q", "--detach", &path, &commit])
        .map_err(|e| e.to_string())?;
    Ok(work.to_path_buf())
}

/// Take a snapshot worktree away again. Never a bare `worktree prune`.
pub fn drop_snapshot(copy: &Path, work: &Path) {
    if work.exists() {
        let path = work.to_string_lossy().into_owned();
        // The folder first: older git deletes through a junction in it.
        let _ = std::fs::remove_dir_all(work);
        if !work.exists() {
            let _ = crate::git::git(copy, &["worktree", "remove", "--force", "--force", &path]);
        }
    }
}

/// Record the outcome of challenge `number`, once.
pub fn decide(
    run_dir: &Path,
    number: u32,
    outcome: &str,
    answer: &str,
    why: &str,
) -> Result<String, String> {
    let challenges = Challenges::of_run(run_dir);
    let Some(mut record) = challenges.get(number) else {
        return Err(format!("There is no challenge {number}."));
    };
    let outcome = match outcome.trim() {
        "kept" => Verdict::Kept,
        "changed" => Verdict::Changed,
        _ => return Err("The outcome is kept or changed.".into()),
    };
    if answer.trim().is_empty() || why.trim().is_empty() {
        return Err("Give the final answer and why.".into());
    }
    if record.decision.is_some() {
        return Err(format!("Challenge {number} is already decided."));
    }
    record.decision = Some(Decision {
        outcome,
        answer: answer.trim().chars().take(MAX_TEXT).collect(),
        why: why.trim().chars().take(MAX_TEXT).collect(),
    });
    challenges.save(&record)?;
    Ok(format!(
        "Saved: challenge {number}, pick {}.",
        match outcome {
            Verdict::Kept => "kept",
            Verdict::Changed => "changed",
        }
    ))
}

/* --------------------------------------------------------------- the desk */

struct DeskRun {
    place: AskPlace,
    /// One challenge at a time per run.
    asking: Mutex<()>,
}

/// The runs whose `ask` and `decide` the door answers, by their id there.
#[derive(Default)]
pub struct Desk {
    runs: Mutex<HashMap<String, Arc<DeskRun>>>,
}

impl Desk {
    pub fn open(&self, run: &str, place: AskPlace) {
        let entry = Arc::new(DeskRun {
            place,
            asking: Mutex::new(()),
        });
        if let Ok(mut runs) = self.runs.lock() {
            runs.insert(run.to_string(), entry);
        }
    }

    pub fn close(&self, run: &str) {
        if let Ok(mut runs) = self.runs.lock() {
            runs.remove(run);
        }
    }

    fn get(&self, run: &str) -> Option<Arc<DeskRun>> {
        self.runs.lock().ok()?.get(run).cloned()
    }

    /// The door's answer to `ask` or `decide`; `None` for every other call.
    pub fn answer(&self, request: &Request) -> Option<(u16, Value)> {
        let Caller::Agent(run) = &request.caller else {
            return None;
        };
        let refused = |line: String| Some((200, json!({ "ok": false, "line": line })));
        match request.call {
            Call::Ask => {
                let Some(entry) = self.get(run) else {
                    return Some((404, Value::Null));
                };
                let choice = match ChallengeRequest::from_value(&request.body) {
                    Ok(choice) => choice,
                    Err(why) => return refused(why),
                };
                let _one = entry.asking.lock().unwrap_or_else(|p| p.into_inner());
                match ask(&entry.place, choice) {
                    Ok(reply) => Some((200, reply.to_json(&entry.place.agent.tool()))),
                    Err(why) => refused(format!("The challenge could not be saved: {why}")),
                }
            }
            Call::Decide => {
                let Some(entry) = self.get(run) else {
                    return Some((404, Value::Null));
                };
                let text = |key: &str| {
                    request
                        .body
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                };
                let number = request
                    .body
                    .get("number")
                    .and_then(|n| {
                        n.as_u64()
                            .or_else(|| n.as_str().and_then(|s| s.trim().parse().ok()))
                    })
                    .and_then(|n| u32::try_from(n).ok());
                let Some(number) = number else {
                    return refused("Give the challenge's number.".into());
                };
                match decide(
                    &entry.place.run_dir,
                    number,
                    &text("outcome"),
                    &text("answer"),
                    &text("why"),
                ) {
                    Ok(line) => Some((200, json!({ "ok": true, "line": line }))),
                    Err(line) => refused(line),
                }
            }
            _ => None,
        }
    }
}

/// Let the door answer `ask` and `decide` from `desk`.
pub fn connect(door: &Door, desk: Arc<Desk>) {
    door.set_handler(Arc::new(move |request: &Request| desk.answer(request)));
}

/* ------------------------------------------------------------ the answers */

/// One row of `ANSWERS.md`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AnswerRow {
    pub step: String,
    pub question: String,
    pub answer: String,
    pub why: String,
    /// The Check this cell, as written.
    pub check: String,
    pub routine: bool,
}

/// How a row is judged, first first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Group {
    /// Marked, challenged strongly, and the pick was kept anyway.
    OverruledStrong,
    NotChallenged,
    Marked,
    Choice,
    Routine,
}

/// A row joined with its challenge.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinedRow {
    pub row: AnswerRow,
    /// The reason it is marked, or empty.
    pub mark: String,
    /// The mark was added by XSI (a new package, or the check for missed
    /// marks), not by the agent.
    pub added_by_xsi: bool,
    pub new_package: bool,
    pub challenge: Option<ChallengeRecord>,
    pub not_challenged: bool,
    pub group: Group,
}

fn cells(line: &str) -> Vec<String> {
    let line = line.trim();
    let inner = line.strip_prefix('|').unwrap_or(line);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    let mut out = Vec::new();
    let mut cell = String::new();
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' && chars.peek() == Some(&'|') {
            cell.push('|');
            chars.next();
        } else if c == '|' {
            out.push(cell.trim().to_string());
            cell.clear();
        } else {
            cell.push(c);
        }
    }
    out.push(cell.trim().to_string());
    out
}

fn is_separator(line: &str) -> bool {
    let t = line.trim();
    t.starts_with('|') && t.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

/// The rows of an `ANSWERS.md`: `## Choices` and `## Routine` tables, by
/// their header names.
pub fn parse_answers(text: &str) -> Vec<AnswerRow> {
    let mut rows = Vec::new();
    let mut section: Option<bool> = None; // Some(routine)
    let mut header: Vec<String> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if let Some(title) = t.strip_prefix("## ") {
            let title = title.trim().to_lowercase();
            section = if title.starts_with("choices") {
                Some(false)
            } else if title.starts_with("routine") {
                Some(true)
            } else {
                None
            };
            header.clear();
            continue;
        }
        let Some(routine) = section else { continue };
        if !t.starts_with('|') {
            if !t.is_empty() {
                header.clear();
            }
            continue;
        }
        if is_separator(t) {
            continue;
        }
        let row = cells(t);
        if header.is_empty() {
            header = row.iter().map(|c| c.to_lowercase()).collect();
            continue;
        }
        let get = |name: &str| -> String {
            header
                .iter()
                .position(|h| h == name)
                .and_then(|i| row.get(i).cloned())
                .unwrap_or_default()
        };
        let parsed = AnswerRow {
            step: get("step"),
            question: get("question"),
            answer: get("answer"),
            why: get("why"),
            check: if routine {
                String::new()
            } else {
                get("check this")
            },
            routine,
        };
        if !parsed.question.is_empty() || !parsed.answer.is_empty() {
            rows.push(parsed);
        }
    }
    rows
}

/// Whether a row is about adding a new package.
pub fn about_new_package(row: &AnswerRow) -> bool {
    let text = format!("{} {}", row.question, row.answer).to_lowercase();
    const SIGNS: [&str; 14] = [
        "new package",
        "new dependency",
        "new library",
        "new crate",
        "add a package",
        "add a dependency",
        "add a library",
        "add a crate",
        "adds a dependency",
        "npm install",
        "cargo add",
        "pip install",
        "yarn add",
        "pnpm add",
    ];
    SIGNS.iter().any(|sign| text.contains(sign))
}

/// The challenge number a Check this cell names (`challenge 3`).
fn challenge_number(cell: &str) -> Option<u32> {
    let lower = cell.to_lowercase();
    let at = lower.find("challenge")?;
    lower[at + "challenge".len()..]
        .trim_start()
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .and_then(|n| n.parse().ok())
}

/// The mark's own words, without the challenge part.
fn mark_words(cell: &str) -> String {
    let lower = cell.to_lowercase();
    let cut = ["not challenged", "challenge"]
        .iter()
        .filter_map(|w| lower.find(w))
        .min()
        .unwrap_or(cell.len());
    cell[..cut]
        .trim()
        .trim_end_matches([',', ';', '.', '-'])
        .trim()
        .to_string()
}

/// Join the rows with the run's challenges and the marks XSI added, in the
/// order for judging: overruled strong challenges, "not challenged" rows, the
/// other marks, then the unmarked choices and the routine rows.
pub fn join(
    rows: &[AnswerRow],
    challenges: &BTreeMap<u32, ChallengeRecord>,
    added: &BTreeMap<String, String>,
) -> Vec<JoinedRow> {
    let mut joined: Vec<JoinedRow> = rows
        .iter()
        .map(|row| {
            let cell = row.check.trim();
            let mut mark = if cell.is_empty() {
                String::new()
            } else {
                let words = mark_words(cell);
                if words.is_empty() {
                    "marked".to_string()
                } else {
                    words
                }
            };
            let mut added_by_xsi = false;
            if mark.is_empty() {
                if let Some(extra) = added
                    .iter()
                    .find(|(q, _)| same_question(q, &row.question))
                    .map(|(_, m)| m.clone())
                {
                    mark = extra;
                    added_by_xsi = true;
                }
            }
            let new_package = about_new_package(row);
            if new_package && mark.is_empty() {
                mark = "a new package".to_string();
                added_by_xsi = true;
            }
            let challenge = challenge_number(cell)
                .and_then(|n| challenges.get(&n).cloned())
                .or_else(|| {
                    (!mark.is_empty()).then(|| {
                        challenges
                            .values()
                            .find(|c| same_question(&c.request.question, &row.question))
                            .cloned()
                    })?
                });
            let not_challenged = !mark.is_empty()
                && (cell.to_lowercase().contains("not challenged")
                    || challenge
                        .as_ref()
                        .is_none_or(|c| c.not_challenged || c.answer.is_none()));
            let overruled = challenge.as_ref().is_some_and(|c| {
                c.answer.as_ref().map(|a| a.strength) == Some(Weight::Strong)
                    && c.decision.as_ref().map(|d| d.outcome) == Some(Verdict::Kept)
            });
            let group = if row.routine && mark.is_empty() {
                Group::Routine
            } else if mark.is_empty() {
                Group::Choice
            } else if overruled {
                Group::OverruledStrong
            } else if not_challenged {
                Group::NotChallenged
            } else {
                Group::Marked
            };
            JoinedRow {
                row: row.clone(),
                mark,
                added_by_xsi,
                new_package,
                challenge,
                not_challenged,
                group,
            }
        })
        .collect();
    // Stable: rows keep the agent's order within a group.
    joined.sort_by_key(|j| j.group);
    joined
}

/// The rows of every `ANSWERS.md` of the run: `specs/_xsi/` (the idea step)
/// first, then the feature's (in `specs--completed/` once archived).
pub fn read_rows(copy: &Path, feature: Option<&str>) -> Vec<AnswerRow> {
    let mut files = vec![copy.join(XSI_SPEC_DIR).join("ANSWERS.md")];
    if let Some(feature) = feature {
        let file = copy.join("specs").join(feature).join("ANSWERS.md");
        // Once Finalize archived the spec, its answers are read there.
        let archived = copy
            .join(super::steps::ARCHIVE_DIR)
            .join(feature)
            .join("ANSWERS.md");
        files.push(if file.is_file() || !archived.is_file() {
            file
        } else {
            archived
        });
    }
    files
        .iter()
        .filter_map(|f| std::fs::read_to_string(f).ok())
        .flat_map(|text| parse_answers(&text))
        .collect()
}

fn cell_text(text: &str) -> String {
    text.replace('|', "\\|").replace(['\r', '\n'], " ")
}

/// The joined list as Markdown, for the run's `answers.md`.
pub fn render(joined: &[JoinedRow]) -> String {
    let mut out = String::from("# Answers\n\n## Choices\n\n| Step | Question | Answer | Why | Check this | Challenge |\n| --- | --- | --- | --- | --- | --- |\n");
    for j in joined.iter().filter(|j| j.group != Group::Routine) {
        let challenge = match &j.challenge {
            Some(c) if c.answer.is_some() => {
                let a = c.answer.as_ref().map(|a| a.strength.word()).unwrap_or("");
                let d = match c.decision.as_ref().map(|d| d.outcome) {
                    Some(Verdict::Kept) => "kept",
                    Some(Verdict::Changed) => "changed",
                    None => "not decided",
                };
                format!("{} ({a}, {d})", c.number)
            }
            _ if j.not_challenged => "not challenged".to_string(),
            _ => String::new(),
        };
        let mark = if j.added_by_xsi {
            format!("{} (added by XSI)", j.mark)
        } else {
            j.mark.clone()
        };
        out.push_str(&format!(
            "| {} | {} | {} | {} | {} | {} |\n",
            cell_text(&j.row.step),
            cell_text(&j.row.question),
            cell_text(&j.row.answer),
            cell_text(&j.row.why),
            cell_text(&mark),
            cell_text(&challenge)
        ));
    }
    out.push_str("\n## Routine\n\n| Step | Question | Answer | Why |\n| --- | --- | --- | --- |\n");
    for j in joined.iter().filter(|j| j.group == Group::Routine) {
        out.push_str(&format!(
            "| {} | {} | {} | {} |\n",
            cell_text(&j.row.step),
            cell_text(&j.row.question),
            cell_text(&j.row.answer),
            cell_text(&j.row.why)
        ));
    }
    out
}

/// Join the run's answers and keep them as `answers.md` and `answers.json`
/// in the run's folder.
pub fn keep_answers(
    run_dir: &Path,
    copy: &Path,
    feature: Option<&str>,
    added: &BTreeMap<String, String>,
) -> Result<Vec<JoinedRow>, String> {
    let rows = read_rows(copy, feature);
    let joined = join(&rows, &Challenges::of_run(run_dir).all(), added);
    std::fs::create_dir_all(run_dir).map_err(|e| e.to_string())?;
    for (name, text) in [
        ("answers.md", render(&joined)),
        (
            "answers.json",
            serde_json::to_string_pretty(&joined).map_err(|e| e.to_string())?,
        ),
    ] {
        let temp = run_dir.join(format!("{name}.tmp"));
        std::fs::write(&temp, text).map_err(|e| e.to_string())?;
        std::fs::rename(&temp, run_dir.join(name)).map_err(|e| e.to_string())?;
    }
    Ok(joined)
}

/// The marked rows, for the run's record.
pub fn marks_of(joined: &[JoinedRow]) -> Vec<MarkRecord> {
    joined
        .iter()
        .filter(|j| !j.mark.is_empty())
        .map(|j| MarkRecord {
            step: j.row.step.clone(),
            question: j.row.question.clone(),
            answer: j.row.answer.clone(),
            mark: j.mark.clone(),
            challenge: j.challenge.as_ref().map(|c| c.number),
            not_challenged: j.not_challenged,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::steps::StepEnd;

    fn dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi answers {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A challenger that answers from a list, one answer per try.
    struct Says {
        answers: Mutex<Vec<StepEnd>>,
        jobs: Mutex<Vec<StepJob>>,
    }

    impl Says {
        fn new(answers: Vec<StepEnd>) -> Arc<Says> {
            Arc::new(Says {
                answers: Mutex::new(answers),
                jobs: Mutex::new(Vec::new()),
            })
        }
    }

    impl StepAgent for Says {
        fn tool(&self) -> PathBuf {
            PathBuf::from("/xsi/tools/xsi.mjs")
        }
        fn run(&self, job: &StepJob) -> StepEnd {
            // A challenger reads a snapshot of the copy, with its files.
            assert!(job.folder.join("notes.txt").is_file(), "{:?}", job.folder);
            self.jobs.lock().unwrap().push(job.clone());
            let mut answers = self.answers.lock().unwrap();
            if answers.is_empty() {
                StepEnd::of(Outcome::Silent)
            } else {
                answers.remove(0)
            }
        }
    }

    fn said(text: &str) -> StepEnd {
        StepEnd {
            outcome: Outcome::Done,
            said: Some(text.to_string()),
            usage: None,
            last_words: None,
        }
    }

    fn request(question: &str) -> ChallengeRequest {
        ChallengeRequest {
            step: "plan".into(),
            question: question.into(),
            options: vec!["CSV".into(), "JSON".into()],
            pick: "CSV".into(),
            reasons: "opens in a spreadsheet".into(),
            mark: "changes what people see or do".into(),
        }
    }

    /// A project copy for the challenger to read: a git folder of its own.
    fn copy_of(run_dir: &Path) -> PathBuf {
        let copy = run_dir.with_extension("copy");
        if !copy.join(".git").exists() {
            let _ = std::fs::remove_dir_all(&copy);
            std::fs::create_dir_all(&copy).unwrap();
            crate::git::git(&copy, &["init", "-q"]).unwrap();
            std::fs::write(copy.join("notes.txt"), "a note").unwrap();
        }
        copy
    }

    fn place(run_dir: &Path, agent: Arc<Says>) -> AskPlace {
        AskPlace {
            run_dir: run_dir.to_path_buf(),
            folder: copy_of(run_dir),
            agent,
            strength: Strength::Best,
            try_limit: Duration::from_secs(5),
        }
    }

    #[test]
    fn a_choice_file_needs_every_key() {
        let good = json!({"step":"plan","question":"q","options":["a","b"],"pick":"a","reasons":["one","two"],"mark":"a guess"});
        let request = ChallengeRequest::from_value(&good).unwrap();
        assert_eq!(request.reasons, "one; two");
        let bad = json!({"step":"plan","question":"q","options":[],"pick":"a"});
        let why = ChallengeRequest::from_value(&bad).unwrap_err();
        assert!(why.contains("\"options\""), "{why}");
        assert!(why.contains("\"reasons\""), "{why}");
        assert!(why.contains("\"mark\""), "{why}");
    }

    #[test]
    fn the_answer_is_read_from_the_done_reason() {
        let a = parse_answer("STRENGTH: strong ARGUMENT: JSON is what the tool already reads (src/load.js). BETTER: JSON, since nothing new is needed").unwrap();
        assert_eq!(a.strength, Weight::Strong);
        assert_eq!(
            a.argument,
            "JSON is what the tool already reads (src/load.js)."
        );
        assert_eq!(a.better, "JSON, since nothing new is needed");
        let b = parse_answer("strength: none argument: The pick is right.").unwrap();
        // An answer written with bars still reads.
        let c = parse_answer("STRENGTH: some | ARGUMENT: a point | BETTER: x").unwrap();
        assert_eq!((c.argument.as_str(), c.better.as_str()), ("a point", "x"));
        assert_eq!(b.strength, Weight::None);
        assert_eq!(b.better, "none");
        assert!(parse_answer("I think it is fine").is_none());
        assert!(parse_answer("STRENGTH: maybe ARGUMENT: x").is_none());
        assert!(parse_answer("STRENGTH: some").is_none());
    }

    #[test]
    fn a_challenge_is_numbered_saved_and_decided_once() {
        let run = dir("ask");
        let agent = Says::new(vec![said(
            "STRENGTH: some | ARGUMENT: a point | BETTER: JSON",
        )]);
        let p = place(&run, agent.clone());
        let reply = ask(&p, request("Which format?")).unwrap();
        assert_eq!(reply.number, 1);
        assert_eq!(reply.answer.as_ref().unwrap().strength, Weight::Some);
        let line = reply.line(Path::new("/xsi/tools/xsi.mjs"));
        assert!(line.starts_with("Challenge 1 (some)"), "{line}");
        assert!(line.contains("node \"/xsi/tools/xsi.mjs\" decide 1 <kept|changed>"));
        let job = agent.jobs.lock().unwrap()[0].clone();
        assert!(job.read_only && job.helper);
        // It read a snapshot holding the copy's new file, now taken away.
        assert_eq!(job.folder, run.join("challenges").join("work-1-1"));
        assert!(!job.folder.exists());
        assert!(copy_of(&run).join("notes.txt").is_file());
        assert_eq!(job.strength, Strength::Best);
        assert!(job.prompt.contains("\"question\": \"Which format?\""));
        assert!(job.prompt.contains("node \"/xsi/tools/xsi.mjs\" done"));
        assert!(job.prompt.contains("by itself"));
        assert!(job.prompt.contains("no double quotes"));

        // Asked again (a step cut off and started again): the same number,
        // no new challenger.
        let again = ask(&p, request("which  format?")).unwrap();
        assert_eq!(again, reply);
        assert_eq!(agent.jobs.lock().unwrap().len(), 1);

        // Numbers run through the whole run.
        let agent2 = Says::new(vec![said("STRENGTH: none | ARGUMENT: fine | BETTER: none")]);
        let second = ask(&place(&run, agent2), request("Where does it go?")).unwrap();
        assert_eq!(second.number, 2);

        assert!(decide(&run, 1, "maybe", "CSV", "x").is_err());
        assert!(decide(&run, 9, "kept", "CSV", "x").is_err());
        assert_eq!(
            decide(&run, 1, "kept", "CSV", "spreadsheets matter more").unwrap(),
            "Saved: challenge 1, pick kept."
        );
        assert!(decide(&run, 1, "changed", "JSON", "again")
            .unwrap_err()
            .contains("already decided"));
        let saved = Challenges::of_run(&run).get(1).unwrap();
        assert_eq!(saved.decision.unwrap().outcome, Verdict::Kept);
        assert_eq!(saved.request.pick, "CSV");
        assert!(saved.answer.is_some());
        let _ = std::fs::remove_dir_all(&run);
    }

    #[test]
    fn a_challenge_that_fails_once_is_tried_again_and_twice_is_not_challenged() {
        let run = dir("fails");
        let once = Says::new(vec![
            StepEnd::of(Outcome::Crashed("it quit".into())),
            said("STRENGTH: strong | ARGUMENT: a real point | BETTER: the other"),
        ]);
        let reply = ask(&place(&run, once.clone()), request("Once?")).unwrap();
        assert_eq!(reply.answer.unwrap().strength, Weight::Strong);
        assert_eq!(once.jobs.lock().unwrap().len(), 2);
        let record = Challenges::of_run(&run).get(1).unwrap();
        assert_eq!(record.tries, 2);
        assert_eq!(record.errors.len(), 1);

        let twice = Says::new(vec![said("no idea"), StepEnd::of(Outcome::Silent)]);
        let reply = ask(&place(&run, twice.clone()), request("Twice?")).unwrap();
        assert_eq!(reply.number, 2);
        assert!(reply.answer.is_none());
        assert!(reply.line(Path::new("/t")).contains("not challenged"));
        let record = Challenges::of_run(&run).get(2).unwrap();
        assert!(record.not_challenged);
        assert_eq!(record.errors.len(), 2);
        // Asked again: still not challenged, nothing new started.
        let again = ask(&place(&run, twice.clone()), request("Twice?")).unwrap();
        assert!(again.answer.is_none());
        assert_eq!(twice.jobs.lock().unwrap().len(), 2);

        // A record left unfinished by a cut-off step is tried again under
        // its own number.
        let mut cut = ChallengeRecord {
            number: 3,
            request: request("Cut off?"),
            tries: 1,
            ..ChallengeRecord::default()
        };
        cut.errors.push("Stopped".into());
        Challenges::of_run(&run).save(&cut).unwrap();
        let later = Says::new(vec![said("STRENGTH: none | ARGUMENT: fine | BETTER: none")]);
        let reply = ask(&place(&run, later), request("Cut off?")).unwrap();
        assert_eq!(reply.number, 3);
        assert!(reply.answer.is_some());
        let _ = std::fs::remove_dir_all(&run);
    }

    #[test]
    fn the_desk_answers_only_its_own_runs_ask_and_decide() {
        let run = dir("desk");
        let desk = Desk::default();
        let agent = Says::new(vec![said("STRENGTH: none | ARGUMENT: fine | BETTER: none")]);
        desk.open("7", place(&run, agent));
        let call =
            |call: Call, caller: Caller, body: Value| desk.answer(&Request { call, caller, body });
        let choice = json!({"step":"plan","question":"q","options":["a"],"pick":"a","reasons":"r","mark":"a guess"});
        let (status, body) = call(Call::Ask, Caller::Agent("7".into()), choice.clone()).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body["number"], 1);
        assert_eq!(body["challenged"], true);
        // Another run's key, a check key, another call.
        assert_eq!(
            call(Call::Ask, Caller::Agent("8".into()), choice.clone()).map(|a| a.0),
            Some(404)
        );
        assert!(call(Call::Ask, Caller::Check("7".into()), choice.clone()).is_none());
        assert!(call(Call::Status, Caller::Agent("7".into()), json!({})).is_none());
        let (_, refused) = call(Call::Ask, Caller::Agent("7".into()), json!({"step":"x"})).unwrap();
        assert_eq!(refused["ok"], false);
        let (_, saved) = call(
            Call::Decide,
            Caller::Agent("7".into()),
            json!({"number":"1","outcome":"changed","answer":"b","why":"it argued well"}),
        )
        .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let (_, again) = call(
            Call::Decide,
            Caller::Agent("7".into()),
            json!({"number":1,"outcome":"kept","answer":"a","why":"no"}),
        )
        .unwrap();
        assert_eq!(again["ok"], false);
        desk.close("7");
        assert_eq!(
            call(Call::Decide, Caller::Agent("7".into()), json!({})).map(|a| a.0),
            Some(404)
        );
        let _ = std::fs::remove_dir_all(&run);
    }

    const ANSWERS: &str = "# Answers

## Choices

| Step | Question | Answer | Why | Check this |
| --- | --- | --- | --- | --- |
| plan | Which format? | CSV | spreadsheets | changes what people see or do, challenge 1 |
| plan | Where to save? | home folder | simple | a guess, not challenged |
| plan | Add a parser? | npm install csv-parse | less code | |
| plan | Name of the flag | --share | short | |
| plan | Keep the old command? | yes | users rely on it | hard to undo, challenge 2 |
| plan | Pipe \\| in text? | kept | fine | |

## Routine

| Step | Question | Answer | Why |
| --- | --- | --- | --- |
| plan | Use the terminal? | yes | rule 1 |
";

    #[test]
    fn answers_are_joined_and_ordered_for_judging() {
        let rows = parse_answers(ANSWERS);
        assert_eq!(rows.len(), 7);
        assert_eq!(rows[5].question, "Pipe | in text?");
        assert!(rows[6].routine);
        let mut challenges = BTreeMap::new();
        challenges.insert(
            1,
            ChallengeRecord {
                number: 1,
                request: request("Which format?"),
                answer: Some(ChallengeAnswer {
                    strength: Weight::Strong,
                    argument: "x".into(),
                    better: "JSON".into(),
                }),
                decision: Some(Decision {
                    outcome: Verdict::Kept,
                    answer: "CSV".into(),
                    why: "y".into(),
                }),
                ..ChallengeRecord::default()
            },
        );
        challenges.insert(
            2,
            ChallengeRecord {
                number: 2,
                request: request("Keep the old command?"),
                answer: Some(ChallengeAnswer {
                    strength: Weight::Some,
                    argument: "x".into(),
                    better: "no".into(),
                }),
                decision: Some(Decision {
                    outcome: Verdict::Changed,
                    answer: "no".into(),
                    why: "y".into(),
                }),
                ..ChallengeRecord::default()
            },
        );
        let mut added = BTreeMap::new();
        added.insert(
            "Name of the flag".to_string(),
            "changes what people see or do".to_string(),
        );
        let joined = join(&rows, &challenges, &added);
        let order: Vec<(&str, Group)> = joined
            .iter()
            .map(|j| (j.row.question.as_str(), j.group))
            .collect();
        assert_eq!(
            order,
            vec![
                ("Which format?", Group::OverruledStrong),
                ("Where to save?", Group::NotChallenged),
                ("Add a parser?", Group::NotChallenged),
                ("Name of the flag", Group::NotChallenged),
                ("Keep the old command?", Group::Marked),
                ("Pipe | in text?", Group::Choice),
                ("Use the terminal?", Group::Routine),
            ]
        );
        // A new package is always marked, also when the agent did not.
        let parser = &joined[2];
        assert!(parser.new_package && parser.added_by_xsi);
        assert_eq!(parser.mark, "a new package");
        assert_eq!(joined[0].mark, "changes what people see or do");
        assert_eq!(joined[3].mark, "changes what people see or do");
        assert!(joined[3].added_by_xsi);

        let marks = marks_of(&joined);
        assert_eq!(marks.len(), 5);
        assert_eq!(marks[0].challenge, Some(1));
        let md = render(&joined);
        assert!(md.contains("| plan | Which format? | CSV | spreadsheets | changes what people see or do | 1 (strong, kept) |"), "{md}");
        assert!(
            md.contains("a new package (added by XSI) | not challenged |"),
            "{md}"
        );
        assert!(md.contains("Pipe \\| in text?"), "{md}");
        assert!(md.contains("## Routine\n\n| Step | Question | Answer | Why |\n| --- | --- | --- | --- |\n| plan | Use the terminal? |"));
    }

    #[test]
    fn answers_of_both_folders_are_kept_in_the_run() {
        let copy = dir("keep copy");
        let run = dir("keep run");
        std::fs::create_dir_all(copy.join("specs/_xsi")).unwrap();
        std::fs::create_dir_all(copy.join("specs/share")).unwrap();
        std::fs::write(
            copy.join("specs/_xsi/ANSWERS.md"),
            "## Choices\n\n| Step | Question | Answer | Why | Check this |\n|---|---|---|---|---|\n| idea | Which idea? | share | goal one | changes what people see or do |\n",
        )
        .unwrap();
        std::fs::write(copy.join("specs/share/ANSWERS.md"), ANSWERS).unwrap();
        let joined = keep_answers(&run, &copy, Some("share"), &BTreeMap::new()).unwrap();
        assert_eq!(joined.len(), 8);
        assert!(run.join("answers.md").is_file());
        let data: Vec<JoinedRow> =
            serde_json::from_str(&std::fs::read_to_string(run.join("answers.json")).unwrap())
                .unwrap();
        assert_eq!(data, joined);
        let _ = std::fs::remove_dir_all(&copy);
        let _ = std::fs::remove_dir_all(&run);
    }
}
