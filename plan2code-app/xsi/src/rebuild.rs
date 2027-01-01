//! Making the `XSI` branch again before every run: the newest main plus every
//! run that is not in main yet and was not rejected, in order, each applied as
//! one whole change (`git merge-tree --merge-base`), so a squash-merged run is
//! seen as already in main. Clashes go to one fresh repair agent; a run that
//! cannot be repaired is set aside and the rest go on. The branch moves only
//! once everything is settled, with one `update-ref` that names its old
//! value, so a crash in the middle leaves the old branch whole. XSI's own
//! record in `run.json` says which commits belong to a run; the line in a
//! commit is never read for it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::checks::{new_failures, run_checks, CheckResult};
use crate::git::{self, GitError, Options};
use crate::guard;
use crate::project_check::BRANCH;
use crate::project_copy::{
    cut_links_out, drop_stale_lock, place_private_files, ref_part, run_setup, save_unfinished,
    Cleaned, CopyOf,
};
use crate::repair::{
    self, author_of, message_of, repair_folder, FileReport, RepairAgent, RepairJob, RunCommits,
};
use crate::settings::ProjectSettings;
use crate::store::{check_not_lost, read_json, write_json, Stored};

/* ---------------------------------------------------------- the run file */

/// Where a run stands with the `XSI` branch.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Place {
    /// Not finished yet: not on the branch.
    #[default]
    Building,
    OnStack,
    /// Found in main: it left the stack.
    InMain,
    /// It did not fit and could not be repaired; see `aside_reason`.
    Aside,
    Rejected,
    Failed,
}

/// The question an approved run that clashes waits on.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InMainQuestion {
    pub files: Vec<String>,
    /// `Some(false)`: the person said it is not in main, so a repair may run.
    pub answer: Option<bool>,
}

/// The run's part of `run.json` that the branch builder keeps.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Stack {
    pub place: Place,
    /// Its position on the stack: larger is higher.
    pub order: u64,
    /// What the run is built on now, and its last commit.
    pub base: String,
    pub head: String,
    /// The message a moved or repaired run is committed with.
    pub message: String,
    pub approved: bool,
    /// Moved by a repair, or put back after being set aside.
    pub changed_since_built: bool,
    /// What repairs dropped: shown first when the person judges the run.
    pub dropped: Vec<FileReport>,
    pub unsure: Vec<String>,
    pub aside_reason: Option<String>,
    /// Set aside because a repair left too little of it.
    pub aside_little_left: bool,
    /// Try again was pressed: a repair that leaves little keeps it this time.
    pub keep_even_if_little: bool,
    pub in_main_question: Option<InMainQuestion>,
    /// The refs under `refs/xsi/` its commits are kept under.
    pub kept: Vec<String>,
    /// What happened to it, for the log.
    pub notes: Vec<String>,
    /// The branches Approve copied it to; XSI never touches them again.
    pub approved_branches: Vec<String>,
    /// Why the person rejected it, while it is rejected.
    pub rejected: Option<crate::reject::Rejection>,
}

/// Held while a `run.json` stack is read and written again, so a press
/// (approve, reject) and a rebuild never overwrite each other.
pub(crate) fn stack_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// A rebuild's new state for one run, keeping what changed on disk while the
/// rebuild ran: the person's approval or rejection counts.
fn merged(planned: &RunFile, before: Option<&RunFile>, disk: Option<&RunFile>) -> RunFile {
    let mut run = planned.clone();
    let (Some(before), Some(disk)) = (before, disk) else {
        return run;
    };
    if before == disk {
        return run;
    }
    run.rest = disk.rest.clone();
    run.stack.approved = disk.stack.approved;
    run.stack.approved_branches = disk.stack.approved_branches.clone();
    run.stack.rejected = disk.stack.rejected.clone();
    if disk.stack.place != before.stack.place {
        run.stack.place = disk.stack.place;
        run.stack.order = disk.stack.order;
        run.stack.aside_reason = disk.stack.aside_reason.clone();
    }
    for (mine, theirs) in [
        (&mut run.stack.kept, &disk.stack.kept),
        (&mut run.stack.notes, &disk.stack.notes),
    ] {
        for one in theirs {
            if !mine.contains(one) {
                mine.push(one.clone());
            }
        }
    }
    run
}

impl Stack {
    pub fn commits(&self) -> RunCommits {
        RunCommits {
            base: self.base.clone(),
            head: self.head.clone(),
            message: self.message.clone(),
        }
    }
}

/// `runs/<number>/run.json`: the branch builder's part, and everything else
/// the file holds, kept as it is.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RunFile {
    pub stack: Stack,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

impl Stored for RunFile {
    const SCHEMA: u32 = 1;
}

pub fn runs_folder(home: &Path, name: &str) -> PathBuf {
    home.join("projects").join(name).join("runs")
}

pub fn run_file(home: &Path, name: &str, number: u32) -> PathBuf {
    runs_folder(home, name)
        .join(number.to_string())
        .join("run.json")
}

/// Every run of the project that reads, by number.
pub fn load_runs(home: &Path, name: &str) -> Result<BTreeMap<u32, RunFile>, String> {
    let mut runs = BTreeMap::new();
    let entries = match std::fs::read_dir(runs_folder(home, name)) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(runs),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries.flatten() {
        let Ok(number) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if let Some(run) =
            read_json::<RunFile>(&run_file(home, name, number)).map_err(|e| e.to_string())?
        {
            runs.insert(number, run);
        } else {
            // Without it the next rebuild would take the run off the branch.
            check_not_lost(&run_file(home, name, number)).map_err(|e| e.to_string())?;
        }
    }
    Ok(runs)
}

pub fn save_run(home: &Path, name: &str, number: u32, run: &RunFile) -> Result<(), String> {
    write_json(&run_file(home, name, number), run).map_err(|e| e.to_string())
}

pub(crate) fn top_order(runs: &BTreeMap<u32, RunFile>) -> u64 {
    runs.iter().map(|(n, r)| order_of(*n, r)).max().unwrap_or(0)
}

pub(crate) fn order_of(number: u32, run: &RunFile) -> u64 {
    if run.stack.order > 0 {
        run.stack.order
    } else {
        u64::from(number)
    }
}

/// A finished run joins the top of the stack, once.
pub fn join_stack(
    home: &Path,
    name: &str,
    number: u32,
    commits: &RunCommits,
) -> Result<(), String> {
    let _held = stack_lock();
    let runs = load_runs(home, name)?;
    let mut run = runs.get(&number).cloned().unwrap_or_default();
    // Joined before, its end written only now: the person may have judged it
    // since, and that stands.
    if !matches!(run.stack.place, Place::Building | Place::Failed) {
        return Ok(());
    }
    run.stack.place = Place::OnStack;
    run.stack.order = top_order(&runs) + 1;
    run.stack.base = commits.base.clone();
    run.stack.head = commits.head.clone();
    run.stack.message = commits.message.clone();
    save_run(home, name, number, &run)
}

/* ------------------------------------------------------------ kept refs */

/// Keep a run's commits under `refs/xsi/<project>/runs/<number>/<reason>`, so
/// git never cleans them away; a taken name gets a number. The ref.
pub fn keep_commits(
    folder: &Path,
    name: &str,
    number: u32,
    reason: &str,
    head: &str,
) -> Result<String, String> {
    let first = format!(
        "refs/xsi/{}/runs/{number}/{}",
        ref_part(name),
        ref_part(reason)
    );
    for n in 1..=99 {
        let name = if n == 1 {
            first.clone()
        } else {
            format!("{first}-{n}")
        };
        if let Ok(at) = git::text(folder, &["rev-parse", "--verify", "-q", &name]) {
            if at == head {
                return Ok(name);
            }
            continue;
        }
        match git::git(folder, &["update-ref", &name, head, ""]) {
            Ok(_) => return Ok(name),
            // Taken since the look above: the next name.
            Err(_)
                if git::yes(folder, &["rev-parse", "--verify", "-q", &name]).unwrap_or(false) => {}
            Err(e) => return Err(format!("Run {number}'s commits could not be kept: {e}")),
        }
    }
    Err(format!("{first} and 98 more names are taken."))
}

/// Take a run off the stack for `place` (rejected, failed, set aside),
/// keeping its commits.
pub fn take_off(
    home: &Path,
    copy: &CopyOf,
    number: u32,
    place: Place,
    reason: &str,
) -> Result<(), String> {
    let runs = load_runs(home, &copy.name)?;
    let mut run = runs
        .get(&number)
        .cloned()
        .ok_or_else(|| format!("There is no run {number}."))?;
    keep_run(copy, number, &mut run, place_word(place))?;
    run.stack.place = place;
    if place == Place::Aside {
        run.stack.aside_reason = Some(reason.to_string());
    }
    run.stack.notes.push(reason.to_string());
    save_run(home, &copy.name, number, &run)
}

fn place_word(place: Place) -> &'static str {
    match place {
        Place::Rejected => "rejected",
        Place::Failed => "failed",
        Place::Aside => "aside",
        Place::InMain => "in-main",
        Place::OnStack | Place::Building => "kept",
    }
}

fn keep_run(copy: &CopyOf, number: u32, run: &mut RunFile, reason: &str) -> Result<(), String> {
    if run.stack.head.is_empty() {
        return Ok(());
    }
    let kept = keep_commits(&copy.folder, &copy.name, number, reason, &run.stack.head)?;
    if !run.stack.kept.contains(&kept) {
        run.stack.kept.push(kept);
    }
    Ok(())
}

/* ------------------------------------------------------------- applying */

/// What applying a run on top of the branch gave.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Applied {
    /// The run's last commit on top: its own when nothing under it moved,
    /// otherwise one new commit with the run's message.
    Clean(String),
    /// It adds nothing: it is in main already (a squash merge, too).
    AlreadyInMain,
    /// These files clash.
    Clash(Vec<String>),
}

fn said(error: GitError) -> String {
    error.to_string()
}

fn tree_of(folder: &Path, commit: &str) -> Result<String, String> {
    git::text(folder, &["rev-parse", &format!("{commit}^{{tree}}")]).map_err(said)
}

/// Apply `run` as one whole change on top of `current`. Touches no working
/// folder.
pub fn apply(folder: &Path, current: &str, run: &RunCommits) -> Result<Applied, String> {
    if run.base == current {
        return Ok(Applied::Clean(run.head.clone()));
    }
    let args = [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        &format!("--merge-base={}", run.base),
        current,
        &run.head,
    ];
    let out = match git::git(folder, &args) {
        Ok(out) => out.stdout,
        Err(GitError::Failed {
            code: Some(1),
            stdout,
            ..
        }) => {
            let mut parts = git::split_z(&stdout).into_iter();
            parts.next();
            let mut files: Vec<String> = Vec::new();
            for file in parts {
                let file = file.trim_matches('\n').to_string();
                if !file.is_empty() && !files.contains(&file) {
                    files.push(file);
                }
            }
            return Ok(Applied::Clash(files));
        }
        Err(other) => return Err(said(other)),
    };
    let tree = git::split_z(&out)
        .into_iter()
        .next()
        .map(|t| t.trim().to_string())
        .unwrap_or_default();
    if tree.is_empty() {
        return Err("git merge-tree gave no tree".into());
    }
    if tree == tree_of(folder, current)? {
        return Ok(Applied::AlreadyInMain);
    }
    let message = message_of(folder, run)?;
    let commit = git::text_with(
        folder,
        &["commit-tree", &tree, "-p", current, "-m", &message],
        &author_of(folder, &run.head, Options::default())?,
    )
    .map_err(said)?;
    Ok(Applied::Clean(commit))
}

/* ----------------------------------------------------------- the rebuild */

/// What a rebuild needs.
pub struct Builder<'a> {
    pub home: &'a Path,
    pub copy: &'a CopyOf,
    pub project: &'a ProjectSettings,
    /// The commit of the newest main (`main_branch::newest_main`).
    pub main: String,
    /// The checks on plain main; `None` runs no checks.
    pub on_main: Option<CheckResult>,
    /// The repair agent; `None` repairs nothing (a clash is set aside).
    pub agent: Option<&'a dyn RepairAgent>,
    pub repair_limit: Duration,
}

/// What a rebuild did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Rebuilt {
    /// Where `XSI` is now.
    pub branch_commit: String,
    /// The runs on the branch, from the bottom.
    pub runs: Vec<u32>,
    /// Runs found in main: they left the stack.
    pub dropped_in_main: Vec<u32>,
    /// Runs set aside in this rebuild, with why.
    pub aside: Vec<(u32, String)>,
    /// Approved runs that clash: the person is asked whether each is in main.
    pub asks: Vec<u32>,
    /// Runs a repair changed.
    pub repaired: Vec<u32>,
    /// Set-aside runs that fit again and went back on top.
    pub came_back: Vec<u32>,
    /// Checks that failed once and then passed, for the log.
    pub flaky: Vec<String>,
}

/// The rebuild worked out but not settled: the runs' new state and the
/// commit `XSI` moves to.
pub struct Planned {
    pub runs: BTreeMap<u32, RunFile>,
    pub rebuilt: Rebuilt,
    /// `XSI` as it was when the rebuild began.
    pub old: String,
    /// The runs as the old branch held them.
    known: Vec<RunCommits>,
}

fn branch_ref() -> String {
    format!("refs/heads/{BRANCH}")
}

/// Holds a planned branch until `settle` has moved `XSI` to it.
pub fn planned_ref(name: &str) -> String {
    format!("refs/xsi/{}/planned", ref_part(name))
}

/// Rebuild `XSI` and move it.
pub fn rebuild(b: &Builder) -> Result<Rebuilt, String> {
    let planned = prepare(b)?;
    settle(b, planned)
}

/// Work out the new branch, write each run's new state to its `run.json`,
/// and leave the branch where it is.
pub fn prepare(b: &Builder) -> Result<Planned, String> {
    let folder = &b.copy.folder;
    let old = git::text(folder, &["rev-parse", "--verify", "-q", &branch_ref()])
        .map_err(|_| format!("There is no {BRANCH} branch yet: the copy is not made."))?;
    let original = load_runs(b.home, &b.copy.name)?;
    for number in in_order(&original, Place::OnStack) {
        if commits_gone(folder, &original[&number].stack)? {
            return Err(gone_words(number));
        }
    }
    let mut repairs: BTreeMap<(String, String, String), Result<repair::Repaired, String>> =
        BTreeMap::new();
    let mut runs = original.clone();
    // What earlier passes found: a pass sees those runs as already moved.
    let mut aside_all: Vec<(u32, String)> = Vec::new();
    let mut in_main_all: Vec<u32> = Vec::new();
    // Runs repaired, or come back, in any pass: a later pass reapplies them
    // from their new commits without repairing them again.
    let mut repaired_all: Vec<u32> = Vec::new();
    let mut came_back_all: Vec<u32> = Vec::new();
    let mut flaky: Vec<String> = Vec::new();
    // Runs the person pressed Try again on: checked even when they apply
    // cleanly, since a clean apply runs no repair.
    let try_again: Vec<u32> = original
        .iter()
        .filter(|(_, r)| r.stack.keep_even_if_little)
        .map(|(n, _)| *n)
        .collect();
    // Each pass sets at most one more run aside; one pass per run is the most.
    for _ in 0..=runs.len() {
        let skip: Vec<u32> = aside_all.iter().map(|(n, _)| *n).collect();
        let mut plan = stack(b, &mut runs, &mut repairs, &skip)?;
        aside_all.append(&mut plan.rebuilt.aside);
        in_main_all.append(&mut plan.rebuilt.dropped_in_main);
        came_back_all.append(&mut plan.rebuilt.came_back);
        flaky.append(&mut plan.flaky);
        for number in &plan.repaired {
            if !repaired_all.contains(number) {
                repaired_all.push(*number);
            }
        }
        let on_branch = |numbers: &[u32]| -> Vec<u32> {
            plan.steps
                .iter()
                .map(|(n, _)| *n)
                .filter(|n| numbers.contains(n))
                .collect()
        };
        let repaired_here = on_branch(&repaired_all);
        let came_back_here = on_branch(&came_back_all);
        // The runs that need the checks: repaired ones and Try again ones.
        let checked_here: Vec<u32> = plan
            .steps
            .iter()
            .map(|(n, _)| *n)
            .filter(|n| repaired_here.contains(n) || try_again.contains(n))
            .collect();
        let settled = match &b.on_main {
            _ if checked_here.is_empty() => None,
            None => None,
            Some(on_main) => {
                // The checks once, after all repairs.
                let result = checks_at(b, &plan.commit)?;
                let found = new_failures(
                    &b.copy.path(),
                    b.project,
                    &result,
                    on_main,
                    &rebuild_output(b),
                );
                flaky.extend(found.flaky.iter().cloned());
                (!found.counted.is_empty()).then_some((on_main, found))
            }
        };
        let Some((on_main, found)) = settled else {
            plan.rebuilt.aside = aside_all;
            plan.rebuilt.dropped_in_main = in_main_all;
            plan.rebuilt.came_back = came_back_here;
            plan.repaired = repaired_here;
            return finish(b, plan, runs, &original, old, flaky);
        };
        // Run by run, from the first checked one, for the one that causes them.
        let first = plan
            .steps
            .iter()
            .position(|(n, _)| checked_here.contains(n))
            .unwrap_or(0);
        let mut culprit = None;
        for (number, at) in &plan.steps[first..] {
            let result = checks_at(b, at)?;
            let one = new_failures(
                &b.copy.path(),
                b.project,
                &result,
                on_main,
                &rebuild_output(b),
            );
            flaky.extend(one.flaky.iter().cloned());
            if !one.counted.is_empty() {
                culprit = Some((*number, one.counted));
                break;
            }
        }
        // Found only all together: the last checked run brings them in.
        let (number, counted) = culprit.unwrap_or_else(|| {
            (
                *checked_here.last().unwrap_or(&plan.steps[first].0),
                found.counted,
            )
        });
        let why = if repaired_here.contains(&number) {
            format!(
                "After its repair, checks failed that pass on main: {}.",
                counted.join(", ")
            )
        } else {
            format!(
                "With it on the branch, checks failed that pass on main: {}.",
                counted.join(", ")
            )
        };
        // Runs that came back with no agent go back to waiting as they were,
        // so the next pass tries them again with no agent.
        for back in std::mem::take(&mut came_back_all) {
            if back == number {
                continue;
            }
            if let Some(before) = original.get(&back) {
                runs.insert(back, before.clone());
            }
        }
        if repaired_here.contains(&number) {
            // Its repair is thrown away: set aside as it was before this
            // rebuild, so Try again repairs it afresh and checks the result.
            if let (Some(run), Some(before)) = (runs.get_mut(&number), original.get(&number)) {
                run.stack.base = before.stack.base.clone();
                run.stack.head = before.stack.head.clone();
                run.stack.dropped = before.stack.dropped.clone();
                run.stack.unsure = before.stack.unsure.clone();
                run.stack.changed_since_built = before.stack.changed_since_built;
                run.stack.in_main_question = before.stack.in_main_question.clone();
            }
        }
        set_aside(b, &mut runs, number, &why, false)?;
        aside_all.push((number, why));
    }
    Err("The rebuild did not settle.".into())
}

/// The plan of one pass.
struct Pass {
    commit: String,
    steps: Vec<(u32, String)>,
    repaired: Vec<u32>,
    /// Checks that failed once and then passed while a set-aside run tried
    /// to come back.
    flaky: Vec<String>,
    rebuilt: Rebuilt,
}

fn rebuild_output(b: &Builder) -> PathBuf {
    b.home
        .join("projects")
        .join(&b.copy.name)
        .join("checks-rebuild.txt")
}

/// The checks with the copy at `commit`.
fn checks_at(b: &Builder, commit: &str) -> Result<CheckResult, String> {
    let path = b.copy.path();
    let label = format!("rebuild-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    save_unfinished(b.copy, &label)?;
    cut_links_out(&path, &[commit])?;
    git::fill(&path, &["checkout", "-f", "-q", "--detach", commit]).map_err(said)?;
    git::git(&path, &["clean", "-ffdq"]).map_err(said)?;
    // Main is checked with these files as they are now, so the runs are too.
    place_private_files(b.copy, &b.project.private_files, &mut Cleaned::default())?;
    run_setup(&path, b.project)?;
    Ok(run_checks(&path, b.project, &rebuild_output(b)))
}

fn set_aside(
    b: &Builder,
    runs: &mut BTreeMap<u32, RunFile>,
    number: u32,
    why: &str,
    little_left: bool,
) -> Result<(), String> {
    if let Some(run) = runs.get_mut(&number) {
        keep_run(b.copy, number, run, "aside")?;
        run.stack.place = Place::Aside;
        run.stack.aside_reason = Some(why.to_string());
        run.stack.aside_little_left = little_left;
        run.stack.keep_even_if_little = false;
        run.stack.notes.push(format!("Set aside: {why}"));
    }
    Ok(())
}

/// The runs in stack order.
fn in_order(runs: &BTreeMap<u32, RunFile>, place: Place) -> Vec<u32> {
    let mut numbers: Vec<u32> = runs
        .iter()
        .filter(|(_, r)| r.stack.place == place && !r.stack.head.is_empty())
        .map(|(n, _)| *n)
        .collect();
    numbers.sort_by_key(|n| (order_of(*n, &runs[n]), *n));
    numbers
}

/// The runs below `run` that are left out of the branch: set aside, rejected
/// or failed runs it was built on, that are not in `current`.
fn left_out_under(
    folder: &Path,
    runs: &BTreeMap<u32, RunFile>,
    run: &RunCommits,
    current: &str,
) -> Vec<RunCommits> {
    let ancestor = |a: &str, b: &str| {
        git::yes(folder, &["merge-base", "--is-ancestor", a, b]).unwrap_or(false)
    };
    runs.values()
        .filter(|r| {
            matches!(
                r.stack.place,
                Place::Aside | Place::Rejected | Place::Failed
            ) && !r.stack.head.is_empty()
                && r.stack.head != run.head
                && ancestor(&r.stack.head, &run.base)
                && !ancestor(&r.stack.head, current)
        })
        .map(|r| r.stack.commits())
        .collect()
}

fn places_free(b: &Builder, runs: &BTreeMap<u32, RunFile>) -> bool {
    let waiting = runs
        .values()
        .filter(|r| r.stack.place == Place::OnStack && !r.stack.approved)
        .count();
    waiting < b.project.limits.waiting_runs as usize
}

/// An error once the person stopped what this rebuild is for.
fn not_stopped(b: &Builder) -> Result<(), String> {
    if b.agent.is_some_and(|agent| agent.stopped()) {
        return Err("The rebuild was stopped.".into());
    }
    Ok(())
}

/// One pass: every run on the stack in order, then the set-aside runs that
/// fit again with no agent.
fn stack(
    b: &Builder,
    runs: &mut BTreeMap<u32, RunFile>,
    repairs: &mut BTreeMap<(String, String, String), Result<repair::Repaired, String>>,
    skip: &[u32],
) -> Result<Pass, String> {
    let folder = &b.copy.folder;
    let aside_before: Vec<u32> = in_order(runs, Place::Aside)
        .into_iter()
        .filter(|n| !skip.contains(n))
        .collect();
    let mut current = b.main.clone();
    let mut pass = Pass {
        commit: String::new(),
        steps: Vec::new(),
        repaired: Vec::new(),
        flaky: Vec::new(),
        rebuilt: Rebuilt::default(),
    };
    for number in in_order(runs, Place::OnStack) {
        not_stopped(b)?;
        let commits = runs[&number].stack.commits();
        if runs[&number]
            .stack
            .in_main_question
            .as_ref()
            .is_some_and(|q| q.answer.is_none())
        {
            // Left out until the person answers: its commits stay kept.
            keep_run(
                b.copy,
                number,
                runs.get_mut(&number).expect("listed"),
                "asked",
            )?;
            pass.rebuilt.asks.push(number);
            continue;
        }
        match apply(folder, &current, &commits)? {
            Applied::Clean(commit) => {
                let run = runs.get_mut(&number).expect("listed");
                if commit != run.stack.head {
                    run.stack.base = current.clone();
                    run.stack.head = commit.clone();
                }
                current = commit;
                pass.steps.push((number, current.clone()));
            }
            Applied::AlreadyInMain => {
                let run = runs.get_mut(&number).expect("listed");
                keep_run(b.copy, number, run, "in-main")?;
                run.stack.place = Place::InMain;
                run.stack
                    .notes
                    .push("Found in main: it left the stack.".into());
                pass.rebuilt.dropped_in_main.push(number);
            }
            Applied::Clash(files) => {
                let (approved, answered_no) = {
                    let s = &runs[&number].stack;
                    (
                        s.approved,
                        s.in_main_question.as_ref().and_then(|q| q.answer) == Some(false),
                    )
                };
                if approved && !answered_no {
                    let run = runs.get_mut(&number).expect("listed");
                    run.stack.in_main_question = Some(InMainQuestion {
                        files,
                        answer: None,
                    });
                    keep_run(b.copy, number, run, "asked")?;
                    pass.rebuilt.asks.push(number);
                    continue;
                }
                let Some(agent) = b.agent else {
                    set_aside(
                        b,
                        runs,
                        number,
                        &format!(
                            "It clashes in {} and no agent could repair it.",
                            files.join(", ")
                        ),
                        false,
                    )?;
                    pass.rebuilt.aside.push((
                        number,
                        runs[&number].stack.aside_reason.clone().unwrap_or_default(),
                    ));
                    continue;
                };
                let key = (current.clone(), commits.base.clone(), commits.head.clone());
                let result = match repairs.get(&key) {
                    Some(done) => done.clone(),
                    None => {
                        let left_out = left_out_under(folder, runs, &commits, &current);
                        let job = RepairJob {
                            copy: b.copy,
                            project: b.project,
                            current: &current,
                            run: &commits,
                            left_out: &left_out,
                            worktree: repair_folder(b.copy),
                            limit: b.repair_limit,
                        };
                        let done = repair::repair(&job, agent);
                        // Stopped by the person: no verdict on the run, so it
                        // is not set aside and nothing of this rebuild is kept.
                        not_stopped(b)?;
                        repairs.insert(key, done.clone());
                        done
                    }
                };
                match result {
                    Ok(repaired) => {
                        let keep = runs[&number].stack.keep_even_if_little;
                        if !repaired.report.still_does_its_job && !keep {
                            let why = format!(
                                "Little is left after its repair: {}",
                                repaired.report.reason.trim()
                            );
                            set_aside(b, runs, number, &why, true)?;
                            pass.rebuilt.aside.push((number, why));
                            continue;
                        }
                        let run = runs.get_mut(&number).expect("listed");
                        keep_run(b.copy, number, run, "replaced")?;
                        run.stack.base = current.clone();
                        run.stack.head = repaired.commit.clone();
                        run.stack.changed_since_built = true;
                        let dropped: Vec<FileReport> = repaired
                            .report
                            .files
                            .iter()
                            .filter(|f| !f.dropped.trim().is_empty())
                            .cloned()
                            .collect();
                        run.stack.dropped.splice(0..0, dropped);
                        run.stack
                            .unsure
                            .extend(repaired.report.unsure.iter().cloned());
                        run.stack.notes.push(format!(
                            "Repaired where it clashed in {}.",
                            files.join(", ")
                        ));
                        if let Some(line) = guard::boards_note(&repaired.boards) {
                            if !run.stack.notes.contains(&line) {
                                run.stack.notes.push(line);
                            }
                        }
                        current = repaired.commit;
                        pass.steps.push((number, current.clone()));
                        pass.repaired.push(number);
                    }
                    Err(why) => {
                        set_aside(b, runs, number, &why, false)?;
                        pass.rebuilt.aside.push((number, why));
                    }
                }
            }
        }
    }

    // Set-aside runs that fit again with no agent, the checks passing and a
    // place free, go back on top.
    for number in aside_before {
        if !places_free(b, runs) {
            break;
        }
        // With its commits gone it can only stay set aside.
        if commits_gone(folder, &runs[&number].stack)? {
            continue;
        }
        let commits = runs[&number].stack.commits();
        let commit = match apply(folder, &current, &commits)? {
            Applied::Clean(commit) => commit,
            Applied::AlreadyInMain => {
                let run = runs.get_mut(&number).expect("listed");
                keep_run(b.copy, number, run, "in-main")?;
                run.stack.place = Place::InMain;
                run.stack
                    .notes
                    .push("Found in main while set aside.".into());
                pass.rebuilt.dropped_in_main.push(number);
                continue;
            }
            Applied::Clash(_) => continue,
        };
        if let Some(on_main) = &b.on_main {
            let result = checks_at(b, &commit)?;
            let found = new_failures(
                &b.copy.path(),
                b.project,
                &result,
                on_main,
                &rebuild_output(b),
            );
            pass.flaky.extend(found.flaky);
            if !found.counted.is_empty() {
                continue;
            }
        }
        let top = top_order(runs) + 1;
        let run = runs.get_mut(&number).expect("listed");
        run.stack.place = Place::OnStack;
        run.stack.order = top;
        run.stack.base = current.clone();
        run.stack.head = commit.clone();
        run.stack.changed_since_built = true;
        run.stack.aside_reason = None;
        run.stack.aside_little_left = false;
        run.stack
            .notes
            .push("Fits again: back on top of the stack.".into());
        current = commit;
        pass.steps.push((number, current.clone()));
        pass.rebuilt.came_back.push(number);
    }
    pass.commit = current;
    Ok(pass)
}

fn finish(
    b: &Builder,
    pass: Pass,
    mut runs: BTreeMap<u32, RunFile>,
    original: &BTreeMap<u32, RunFile>,
    old: String,
    flaky: Vec<String>,
) -> Result<Planned, String> {
    // Try again counts for one rebuild only: cleared once it has settled,
    // never between its passes.
    for run in runs.values_mut() {
        run.stack.keep_even_if_little = false;
    }
    // A "not in main" answer covered the clash it was given for, once its run
    // is on the branch. Kept between passes, so a later pass repairs it again
    // instead of asking, and kept on a run set aside, so Try again repairs it.
    for (number, _) in &pass.steps {
        if let Some(run) = runs.get_mut(number) {
            run.stack.in_main_question = None;
        }
    }
    // Every new commit a run.json is about to name sits under the planned
    // commit: hold it under a ref of XSI's own until the branch has moved, so
    // a failed settle or a kill in between loses none of them.
    git::git(
        &b.copy.folder,
        &["update-ref", &planned_ref(&b.copy.name), &pass.commit],
    )
    .map_err(said)?;
    {
        let _held = stack_lock();
        let disk = load_runs(b.home, &b.copy.name)?;
        for (number, run) in &runs {
            if original.get(number) != Some(run) {
                let run = merged(run, original.get(number), disk.get(number));
                save_run(b.home, &b.copy.name, *number, &run)?;
            }
        }
    }
    let mut rebuilt = pass.rebuilt;
    rebuilt.branch_commit = pass.commit;
    rebuilt.runs = pass.steps.iter().map(|(n, _)| *n).collect();
    rebuilt.repaired = pass.repaired;
    let mut seen = std::collections::BTreeSet::new();
    rebuilt.flaky = flaky
        .into_iter()
        .filter(|n| seen.insert(n.clone()))
        .collect();
    let known = original.values().map(|r| r.stack.commits()).collect();
    Ok(Planned {
        runs,
        rebuilt,
        old,
        known,
    })
}

/// `mains.json`: the main commits the branch was built on, oldest first, so a
/// rebuild can tell the person's own old commits from work nobody knows.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct BuiltOn {
    mains: Vec<String>,
}

impl Stored for BuiltOn {
    const SCHEMA: u32 = 1;
}

/// How many mains are kept: only the last ones can still be on the branch.
const MOST_MAINS: usize = 50;

fn mains_file(home: &Path, name: &str) -> PathBuf {
    home.join("projects").join(name).join("mains.json")
}

/// Unread or missing, nothing is known: the worst is a ref too many.
fn built_on(home: &Path, name: &str) -> Vec<String> {
    read_json::<BuiltOn>(&mains_file(home, name))
        .ok()
        .flatten()
        .unwrap_or_default()
        .mains
}

fn note_built_on(b: &Builder) -> Result<(), String> {
    let mut mains = built_on(b.home, &b.copy.name);
    if mains.last() == Some(&b.main) {
        return Ok(());
    }
    mains.retain(|main| *main != b.main);
    mains.push(b.main.clone());
    let extra = mains.len().saturating_sub(MOST_MAINS);
    mains.drain(..extra);
    write_json(&mains_file(b.home, &b.copy.name), &BuiltOn { mains }).map_err(|e| e.to_string())
}

/// Whether the repository at `folder` holds `commit`. A git that fails on a
/// busy computer is asked again.
pub fn has_commit(folder: &Path, commit: &str) -> bool {
    let name = format!("{commit}^{{commit}}");
    git::patiently(|| git::git(folder, &["cat-file", "-e", &name])).is_ok()
}

/// Whether the repository no longer has one of the run's commits, as after it
/// was deleted and cloned again. A git that could not answer is an error, not
/// a yes: commits that are there must still be kept.
pub fn commits_gone(folder: &Path, stack: &Stack) -> Result<bool, String> {
    for commit in [&stack.base, &stack.head] {
        if commit.is_empty() {
            continue;
        }
        let there = git::patiently(|| match git::git(folder, &["cat-file", "-e", commit]) {
            Ok(_) => Ok(true),
            Err(GitError::Failed { code: Some(1), .. }) => Ok(false),
            Err(other) => Err(other),
        });
        if !there.map_err(said)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// What the person is told of a run on the stack whose commits are gone.
pub fn gone_words(number: u32) -> String {
    format!(
        "The commits of run {number} are no longer in this repository (was it cloned again?), so it cannot go on the {BRANCH} branch. Reject run {number} on its page to go on without it."
    )
}

/// Before `XSI` moves from `old` to `new`: commits on it that no run of this
/// project knows (a project removed and added again, a run's file deleted by
/// hand) are kept under a ref, unless a branch or a ref of XSI's holds them.
fn keep_unknown(b: &Builder, old: &str, new: &str, known: &[RunCommits]) -> Result<(), String> {
    let copy = b.copy;
    let folder = &copy.folder;
    let not_xsi = format!("--exclude={BRANCH}");
    let mut ask = vec![
        "rev-list",
        old,
        "--not",
        new,
        &not_xsi,
        "--branches",
        "--remotes",
        "--glob=refs/xsi/*/*",
    ];
    // Commits of main the person has rewritten since are theirs to drop.
    let mains = built_on(b.home, &copy.name);
    ask.extend(
        mains
            .iter()
            .filter(|main| has_commit(folder, main))
            .map(String::as_str),
    );
    let left = git::text(folder, &ask).map_err(|e| e.to_string())?;
    let mut left: std::collections::BTreeSet<String> = left.lines().map(str::to_string).collect();
    for run in known {
        if left.is_empty() {
            return Ok(());
        }
        if run.base.is_empty() || run.head.is_empty() {
            continue;
        }
        let range = format!("{}..{}", run.base, run.head);
        for commit in git::text(folder, &["rev-list", &range])
            .unwrap_or_default()
            .lines()
        {
            left.remove(commit);
        }
    }
    if left.is_empty() {
        return Ok(());
    }
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let short = old.get(..8).unwrap_or(old);
    let name = format!("refs/xsi/{}/branch/{stamp}-{short}", ref_part(&copy.name));
    git::git(folder, &["update-ref", &name, old])
        .map(|_| ())
        .map_err(|e| format!("The {BRANCH} branch holds commits XSI does not know, and they could not be kept: {e}"))
}

/// Move `XSI` to the planned commit, naming its old value, then put the copy
/// on it.
pub fn settle(b: &Builder, planned: Planned) -> Result<Rebuilt, String> {
    let folder = &b.copy.folder;
    let new = &planned.rebuilt.branch_commit;
    let path = b.copy.path();
    keep_unknown(b, &planned.old, new, &planned.known)?;
    note_built_on(b)?;
    // Saved before the branch moves: the copy's HEAD is on it, so afterward
    // every file the rebuild changed would look like unfinished work.
    if path.exists() {
        drop_stale_lock(b.copy)?;
        let label = format!("rebuild-{}", chrono::Local::now().format("%Y%m%d-%H%M%S"));
        save_unfinished(b.copy, &label)?;
    }
    git::git(
        folder,
        &[
            "update-ref",
            "-m",
            "XSI: rebuilt",
            &branch_ref(),
            new,
            &planned.old,
        ],
    )
    .map_err(|e| format!("The {BRANCH} branch moved while it was rebuilt: {e}"))?;
    // The branch holds the new commits now.
    let _ = git::git(folder, &["update-ref", "-d", &planned_ref(&b.copy.name)]);
    if path.exists() {
        cut_links_out(&path, &[&branch_ref()])?;
        git::fill(&path, &["checkout", "-f", "-q", BRANCH]).map_err(said)?;
        git::fill(&path, &["reset", "-q", "--hard", &branch_ref()]).map_err(said)?;
    }
    Ok(planned.rebuilt)
}

/* ------------------------------------------------------ the person's say */

/// The person's answer to "Is this approved run already in main?": yes takes
/// it off the stack, no lets a repair run at the next rebuild.
pub fn answer_in_main(
    home: &Path,
    copy: &CopyOf,
    number: u32,
    in_main: bool,
) -> Result<(), String> {
    let _held = stack_lock();
    let runs = load_runs(home, &copy.name)?;
    let mut run = runs
        .get(&number)
        .cloned()
        .ok_or_else(|| format!("There is no run {number}."))?;
    if in_main {
        if !commits_gone(&copy.folder, &run.stack)? {
            keep_run(copy, number, &mut run, "in-main")?;
        }
        run.stack.place = Place::InMain;
        run.stack.in_main_question = None;
        run.stack
            .notes
            .push("You said it is in main: it left the stack.".into());
    } else {
        let question = run
            .stack
            .in_main_question
            .get_or_insert_with(InMainQuestion::default);
        question.answer = Some(false);
        run.stack
            .notes
            .push("You said it is not in main: a repair may run.".into());
    }
    save_run(home, &copy.name, number, &run)
}

/// The person pressed Try again on a set-aside run: it goes back on top, an
/// agent repairs it where it clashes, and a repair that leaves little keeps
/// it on the stack this time, with what was dropped shown first.
pub fn try_again(b: &Builder, number: u32) -> Result<Rebuilt, String> {
    let held = stack_lock();
    let runs = load_runs(b.home, &b.copy.name)?;
    let before = runs
        .get(&number)
        .cloned()
        .ok_or_else(|| format!("There is no run {number}."))?;
    let mut run = before.clone();
    if run.stack.place != Place::Aside {
        return Err(format!("Run {number} is not set aside."));
    }
    // On the stack it would hold up every rebuild.
    if commits_gone(&b.copy.folder, &run.stack)? {
        return Err(format!(
            "The commits of run {number} are no longer in this repository (was it cloned again?), so it cannot be tried again. You can delete it here."
        ));
    }
    run.stack.place = Place::OnStack;
    run.stack.order = top_order(&runs) + 1;
    run.stack.keep_even_if_little = true;
    run.stack.aside_reason = None;
    run.stack.aside_little_left = false;
    run.stack.notes.push(PRESSED_TRY_AGAIN.into());
    save_run(b.home, &b.copy.name, number, &run)?;
    drop(held);
    let rebuilt = rebuild(b);
    // Stopped, or the agent reached its limit: set aside as it was.
    if rebuilt.is_err() && not_stopped(b).is_err() {
        aside_again(b, number, &before.stack)?;
    }
    rebuilt
}

const PRESSED_TRY_AGAIN: &str = "You pressed Try again.";

/// Undo what [`try_again`] wrote, in the file as it is now: a run the person
/// rejected or approved while the repair went stays as they left it.
fn aside_again(b: &Builder, number: u32, before: &Stack) -> Result<(), String> {
    let _held = stack_lock();
    let Some(mut run) = load_runs(b.home, &b.copy.name)?.remove(&number) else {
        return Ok(());
    };
    let stack = &mut run.stack;
    let judged = stack.approved != before.approved || stack.rejected.is_some();
    if stack.place != Place::OnStack || judged {
        return Ok(());
    }
    stack.place = before.place;
    stack.order = before.order;
    stack.keep_even_if_little = before.keep_even_if_little;
    stack.aside_reason = before.aside_reason.clone();
    stack.aside_little_left = before.aside_little_left;
    if let Some(at) = stack.notes.iter().rposition(|n| n == PRESSED_TRY_AGAIN) {
        stack.notes.remove(at);
    }
    save_run(b.home, &b.copy.name, number, &run)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_press_made_while_the_branch_is_rebuilt_counts() {
        let mut before = RunFile::default();
        before.stack.place = Place::OnStack;
        before.stack.head = "old".into();
        let mut planned = before.clone();
        planned.stack.head = "moved".into();
        let mut disk = before.clone();
        disk.stack.place = Place::Rejected;
        disk.stack.approved = true;
        disk.stack.notes.push("Rejected.".into());
        let run = merged(&planned, Some(&before), Some(&disk));
        assert_eq!(run.stack.place, Place::Rejected);
        assert!(run.stack.approved);
        assert_eq!(run.stack.head, "moved");
        assert_eq!(run.stack.notes, ["Rejected."]);
        assert_eq!(merged(&planned, Some(&before), Some(&before)), planned);
    }
}
