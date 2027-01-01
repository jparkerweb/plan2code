//! Approve: the ticked runs go onto a new branch made from the newest main,
//! one commit each, with one last commit for the changelog entry and the
//! version. It all happens in a short-lived second worktree, so Approve works
//! while a run is going and takes no place in the line. The branch is made
//! only once everything passed: a failed approval leaves no branch, no
//! worktree and no changed state, and a branch once made is never touched
//! again. The `XSI` branch never changes a changelog or a version.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use chrono::{NaiveDate, Utc};
use serde::{Deserialize, Serialize};

use crate::agent_runner::Outcome;
use crate::checks::{
    checks_on_main, copy_private_files, new_failures, run_checks, CheckResult, Scratch,
};
use crate::git::{self, GitError, Options};
use crate::guard;
use crate::main_branch::newest_main;
use crate::project_copy::{
    cut_links_out, identity, parse_test_map, run_setup, safe_relative, CopyOf,
};
use crate::rebuild::{
    apply, commits_gone, gone_words, load_runs, order_of, save_run, stack_lock, Applied, Place,
    RunFile,
};
use crate::repair::{self, author_of, message_of, FileReport, RepairAgent, RepairJob, RunCommits};
use crate::run::record::{NeedsVersion, RunRecord};
use crate::run_log::{self, ChangeKind};
use crate::settings::{ChangelogChoice, ProjectSettings};

/// The most changelog bullets one run adds.
pub const BULLETS_PER_RUN: usize = 3;
/// Where the version agent leaves its answer, inside its worktree.
pub const RELEASE_FILE: &str = "specs/_xsi/release.json";
/// Every approved branch starts so. A `xsi/` folder of branches cannot exist
/// beside the `XSI` branch where file names ignore case (Windows, macOS).
pub const BRANCH_PREFIX: &str = "xsi-";

/// The longest the version agent may take.
pub const SUGGEST_LIMIT: Duration = Duration::from_secs(15 * 60);

/* --------------------------------------------------------- waiting runs */

/// The finished runs that still wait for the person: on the stack, neither
/// approved nor rejected. Set-aside, rejected and failed runs do not count.
pub fn waiting_runs(home: &Path, project: &str) -> Result<Vec<u32>, String> {
    Ok(load_runs(home, project)?
        .into_iter()
        .filter(|(_, r)| r.stack.place == Place::OnStack && !r.stack.approved)
        .map(|(n, _)| n)
        .collect())
}

/* -------------------------------------------------------------- the plan */

/// A ticked run that applies on main only with earlier runs under it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Need {
    pub run: u32,
    /// The earlier runs it needs: offered to the person to tick too.
    pub needs: Vec<u32>,
}

/// What an approval would do.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalPlan {
    /// The newest main the branch is made from.
    pub main: String,
    pub main_note: Option<String>,
    /// The ticked runs, in stack order.
    pub runs: Vec<u32>,
    pub branch: String,
    pub needs: Vec<Need>,
}

/// Work out an approval of the `ticked` runs. Nothing is changed.
pub fn plan_approval(
    home: &Path,
    copy: &CopyOf,
    project: &ProjectSettings,
    ticked: &[u32],
) -> Result<ApprovalPlan, String> {
    let main = newest_main(project, &copy.name)?;
    let all = load_runs(home, &copy.name)?;
    let order = |n: u32| (all.get(&n).map_or(0, |r| order_of(n, r)), n);
    let mut runs: Vec<u32> = ticked.to_vec();
    runs.sort_by_key(|n| order(*n));
    runs.dedup();
    if runs.is_empty() {
        return Err("Tick at least one run.".into());
    }
    check_on_stack(&all, &runs)?;
    let folder = &copy.folder;
    for number in &runs {
        if commits_gone(folder, &all[number].stack)? {
            return Err(gone_words(*number));
        }
    }
    let mut current = main.commit.clone();
    let mut used: Vec<u32> = Vec::new();
    let mut needs = Vec::new();
    for number in &runs {
        match apply(folder, &current, &all[number].stack.commits())? {
            Applied::Clean(commit) => current = commit,
            Applied::AlreadyInMain => {
                return Err(format!("Run {number} is in {} already.", copy.main_branch))
            }
            Applied::Clash(_) => {
                let mut earlier: Vec<u32> = all
                    .iter()
                    .filter(|(n, r)| {
                        r.stack.place == Place::OnStack
                            && !runs.contains(n)
                            && !used.contains(n)
                            && order(**n) < order(*number)
                    })
                    .map(|(n, _)| *n)
                    .collect();
                earlier.sort_by_key(|n| order(*n));
                let mut there = Vec::new();
                for n in earlier {
                    if !commits_gone(folder, &all[&n].stack)? {
                        there.push(n);
                    }
                }
                let earlier = there;
                if let Some((needed, commit)) =
                    needed_by(folder, &current, &all, &earlier, *number)?
                {
                    used.extend(&needed);
                    needs.push(Need {
                        run: *number,
                        needs: needed,
                    });
                    current = commit;
                }
                // Otherwise it clashes with main itself: a repair's work.
            }
        }
    }
    let branch = branch_name(home, copy, &runs)?;
    Ok(ApprovalPlan {
        main: main.commit,
        main_note: main.note,
        runs,
        branch,
        needs,
    })
}

fn check_on_stack(all: &BTreeMap<u32, RunFile>, runs: &[u32]) -> Result<(), String> {
    for number in runs {
        match all.get(number) {
            Some(r) if r.stack.place == Place::OnStack && !r.stack.head.is_empty() => {}
            Some(_) => return Err(format!("Run {number} is not on the XSI branch.")),
            None => return Err(format!("There is no run {number}.")),
        }
    }
    Ok(())
}

/// The fewest of `earlier` that let `number` apply cleanly on `current`, with
/// the commit they give; `None` when not even all of them do.
fn needed_by(
    folder: &Path,
    current: &str,
    all: &BTreeMap<u32, RunFile>,
    earlier: &[u32],
    number: u32,
) -> Result<Option<(Vec<u32>, String)>, String> {
    let with = |under: &[u32]| -> Result<Option<String>, String> {
        let mut at = current.to_string();
        for n in under {
            if let Applied::Clean(commit) = apply(folder, &at, &all[n].stack.commits())? {
                at = commit;
            }
        }
        Ok(match apply(folder, &at, &all[&number].stack.commits())? {
            Applied::Clean(commit) => Some(commit),
            _ => None,
        })
    };
    let mut needed = earlier.to_vec();
    let Some(mut commit) = with(&needed)? else {
        return Ok(None);
    };
    for candidate in earlier.iter().rev() {
        let less: Vec<u32> = needed.iter().copied().filter(|n| n != candidate).collect();
        if let Some(found) = with(&less)? {
            needed = less;
            commit = found;
        }
    }
    Ok((!needed.is_empty()).then_some((needed, commit)))
}

fn record_of(home: &Path, project: &str, number: u32) -> Result<RunRecord, String> {
    RunRecord::load(home, project, number)?.ok_or_else(|| format!("There is no run {number}."))
}

/// Up to four words of `text`, safe in a branch name.
fn first_words(text: &str) -> String {
    let lower = text.to_lowercase();
    let mut words = String::new();
    for word in lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .take(4)
    {
        if words.len() + word.len() > 40 {
            break;
        }
        if !words.is_empty() {
            words.push('-');
        }
        words.push_str(word);
    }
    words
}

/// `xsi-12-export-a-theme`, or `xsi-12-14-<first words>` for several, with a
/// number added when the name is taken.
fn branch_name(home: &Path, copy: &CopyOf, runs: &[u32]) -> Result<String, String> {
    let numbers: Vec<String> = runs.iter().map(u32::to_string).collect();
    let record = record_of(home, &copy.name, runs[0])?;
    let mut words = first_words(record.idea.as_deref().unwrap_or_default());
    if words.is_empty() {
        words = first_words(record.feature.as_deref().unwrap_or("run"));
    }
    free_name(
        &copy.folder,
        &format!("{BRANCH_PREFIX}{}-{words}", numbers.join("-")),
    )
}

fn free_name(folder: &Path, wanted: &str) -> Result<String, String> {
    let taken: Vec<String> = git::text(
        folder,
        &["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
    )
    .map_err(said)?
    .lines()
    .map(str::to_lowercase)
    .collect();
    let mut name = wanted.to_string();
    let mut n = 2;
    while taken.contains(&name.to_lowercase()) {
        name = format!("{wanted}-{n}");
        n += 1;
    }
    Ok(name)
}

fn said(error: GitError) -> String {
    error.to_string()
}

/* --------------------------------------------------------------- versions */

/// A version number: two to four numbers with dots.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(pub Vec<u64>);

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let parts: Vec<String> = self.0.iter().map(u64::to_string).collect();
        write!(f, "{}", parts.join("."))
    }
}

/// How big a change is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Bump {
    #[default]
    Patch,
    Minor,
    Major,
}

/// The versions written in `line`, with where each is. Dates are not one.
pub fn find_versions(line: &str) -> Vec<(std::ops::Range<usize>, Version)> {
    let bytes = line.as_bytes();
    let digit = |i: usize| bytes.get(i).is_some_and(u8::is_ascii_digit);
    let mut found = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if !digit(i) {
            i += 1;
            continue;
        }
        let start = i;
        while digit(i) || (bytes.get(i) == Some(&b'.') && digit(i + 1)) {
            i += 1;
        }
        let before = |n: usize| start.checked_sub(n).map(|at| bytes[at]);
        let joined = match before(1) {
            Some(b'v' | b'V') => before(2).is_some_and(|c| c.is_ascii_alphanumeric()),
            Some(c) => c.is_ascii_alphanumeric() || c == b'.' || c == b'_',
            None => false,
        };
        let parts: Vec<u64> = line[start..i]
            .split('.')
            .filter_map(|p| p.parse().ok())
            .collect();
        let year = |n: u64| (1900..2200).contains(&n);
        let date = parts.len() == 3 && (year(parts[0]) || year(parts[2]));
        let dots = line[start..i].matches('.').count();
        if !joined && !date && (1..=3).contains(&dots) && parts.len() == dots + 1 {
            found.push((start..i, Version(parts)));
        }
    }
    found
}

/// Whether the number ending at `end` goes on as a prerelease or a build
/// (`-beta.1`, `+4`, `rc1`, `.dev1`).
fn suffixed(line: &str, end: usize) -> bool {
    let rest = &line[end..];
    match rest.strip_prefix(['-', '+']) {
        Some(tail) => tail.starts_with(|c: char| c.is_ascii_alphanumeric()),
        None => rest
            .strip_prefix('.')
            .unwrap_or(rest)
            .starts_with(|c: char| c.is_ascii_alphabetic()),
    }
}

/// Whether the suffix after `end` names a prerelease (`rc1`, `-beta.1`,
/// `.dev1`), not a label such as `-blue` or `.zip`.
fn prerelease(line: &str, end: usize) -> bool {
    let word: String = line[end..]
        .trim_start_matches(['-', '.'])
        .chars()
        .take_while(char::is_ascii_alphabetic)
        .collect();
    let known = [
        "a", "alpha", "b", "beta", "rc", "pre", "preview", "dev", "post", "snapshot",
    ];
    known.contains(&word.to_ascii_lowercase().as_str())
}

fn parse_version(text: &str) -> Option<Version> {
    let text = text.trim();
    let text = text.strip_prefix(['v', 'V']).unwrap_or(text);
    let found = find_versions(text);
    match found.as_slice() {
        [(range, version)] if *range == (0..text.len()) => Some(version.clone()),
        _ => None,
    }
}

/// The next number nobody has taken, a `bump` above `current`.
pub fn next_free(current: &Version, bump: Bump, taken: &BTreeSet<Version>) -> Version {
    let mut parts = current.0.clone();
    let at = match bump {
        Bump::Major => 0,
        Bump::Minor => 1,
        Bump::Patch => 2,
    }
    .min(parts.len().saturating_sub(1));
    loop {
        parts[at] += 1;
        parts.iter_mut().skip(at + 1).for_each(|p| *p = 0);
        let next = Version(parts.clone());
        if !taken.contains(&next) {
            return next;
        }
    }
}

/// A number the person typed, held to the project's format and the taken
/// ones.
pub fn check_version(
    typed: &str,
    current: &Version,
    taken: &BTreeSet<Version>,
) -> Result<Version, String> {
    let version = parse_version(typed)
        .filter(|v| v.0.len() == current.0.len())
        .ok_or_else(|| format!("\"{typed}\" is not written like this project's {current}."))?;
    if taken.contains(&version) {
        return Err(format!("Version {version} is taken already."));
    }
    Ok(version)
}

fn show_at(folder: &Path, commit: &str, file: &str) -> Option<String> {
    git::git(folder, &["cat-file", "blob", &format!("{commit}:{file}")])
        .ok()
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The changelog's name at `commit`: `CHANGELOG.md` or `CHANGELOG`, any case.
fn changelog_at(folder: &Path, commit: &str) -> Option<String> {
    let out = git::git(folder, &["ls-tree", "-z", "--name-only", commit]).ok()?;
    git::split_z(&out.stdout).into_iter().find(|name| {
        let lower = name.to_lowercase();
        lower == "changelog.md" || lower == "changelog"
    })
}

fn heading_versions(text: &str) -> impl Iterator<Item = Version> + '_ {
    text.lines()
        .filter(|line| line.starts_with('#'))
        .filter_map(|line| find_versions(line).into_iter().next().map(|(_, v)| v))
}

fn file_name(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_lowercase()
}

fn structured(name: &str, text: &str) -> bool {
    [".json", ".toml", ".py"]
        .iter()
        .any(|end| name.ends_with(end))
        || (name.ends_with(".lock") && text.contains("[[package]]"))
}

/// The version a confirmed version file holds. A structured file says it on
/// its own version line, and so does a file that is nothing but a number
/// (`VERSION`). In any other file a number counts only when it is
/// one of `known` (other version files, the changelog, the tags), or, with
/// none known, when it is the only one in the file.
fn version_in(path: &str, text: &str, known: &[Version]) -> Option<Version> {
    let name = file_name(path);
    let lines: Vec<&str> = text.lines().collect();
    if structured(&name, text) {
        let own = guard::own_version_lines(&name, text);
        return own.iter().find_map(|n| {
            find_versions(lines[n - 1])
                .into_iter()
                .next()
                .map(|(_, v)| v)
        });
    }
    if let Some(lone) = parse_version(text) {
        return Some(lone);
    }
    let found: Vec<Version> = lines
        .iter()
        .flat_map(|l| find_versions(l).into_iter().map(|(_, v)| v))
        .collect();
    if known.is_empty() {
        let first = found.first()?;
        found.iter().all(|v| v == first).then(|| first.clone())
    } else {
        found.into_iter().find(|v| known.contains(v))
    }
}

/// The versions the project's version files hold on `commit`.
fn file_versions(folder: &Path, project: &ProjectSettings, commit: &str) -> Vec<Version> {
    let files: Vec<(String, String)> = project
        .version_files
        .iter()
        .filter_map(|f| safe_relative(f))
        .filter_map(|f| show_at(folder, commit, &f).map(|text| (f, text)))
        .collect();
    let mut known: Vec<Version> = files
        .iter()
        .filter(|(f, text)| structured(&file_name(f), text))
        .filter_map(|(f, text)| version_in(f, text, &[]))
        .collect();
    known.extend(
        changelog_at(folder, commit)
            .and_then(|n| show_at(folder, commit, &n))
            .and_then(|text| heading_versions(&text).next()),
    );
    known.extend(tag_versions(folder).into_iter().max());
    files
        .iter()
        .filter_map(|(f, text)| version_in(f, text, &known))
        .collect()
}

/// `text` with the project's version set to `new`; `None` when there was no
/// place for it.
pub fn set_version(path: &str, text: &str, old: &Version, new: &Version) -> Option<String> {
    let name = file_name(path);
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let structured = structured(&name, text);
    let mut own: BTreeSet<usize> = if structured {
        guard::own_version_lines(&name, text)
    } else {
        BTreeSet::new()
    };
    // Workspace members of a lock file may have versions of their own.
    if name.ends_with(".lock") {
        own.retain(|n| {
            find_versions(lines[n - 1])
                .first()
                .is_some_and(|(_, v)| v == old)
        });
    }
    // A file that is nothing but a number is its own version line.
    let lone = !structured && parse_version(text).is_some();
    let one_word = !structured && !text.trim().contains(char::is_whitespace);
    let mut out = String::new();
    let mut changed = false;
    for (i, line) in lines.iter().enumerate() {
        let mut line = line.to_string();
        let found = find_versions(&line);
        // A version line takes the new number whatever it said, so a file
        // that fell behind is caught up; other text only where it says `old`.
        let mut ranges: Vec<_> = if lone || own.contains(&(i + 1)) {
            found.into_iter().take(1).collect()
        } else if !structured {
            found.into_iter().filter(|(_, v)| v == old).collect()
        } else {
            Vec::new()
        };
        // A prerelease is the person's to move on: a new number with the old
        // suffix would be wrong. Running text also holds labels, so there only
        // a suffix that names a prerelease counts.
        ranges.retain(|(range, _)| {
            !suffixed(&line, range.end) || !(structured || one_word || prerelease(&line, range.end))
        });
        for (range, _) in ranges.into_iter().rev() {
            line.replace_range(range, &new.to_string());
            changed = true;
        }
        out.push_str(&line);
    }
    changed.then_some(out)
}

/// The project's version on `commit`: the highest in its version files, else
/// the changelog's newest heading, else the highest tag.
pub fn current_version(folder: &Path, project: &ProjectSettings, commit: &str) -> Option<Version> {
    file_versions(folder, project, commit)
        .into_iter()
        .max()
        .or_else(|| {
            let name = changelog_at(folder, commit)?;
            let found = heading_versions(&show_at(folder, commit, &name)?).next();
            found
        })
        .or_else(|| tag_versions(folder).into_iter().max())
}

/// The manifests setup looks in for the project's version.
const VERSION_MANIFESTS: [&str; 6] = [
    "package.json",
    "version.json",
    "Cargo.toml",
    "pyproject.toml",
    "setup.py",
    "VERSION",
];

/// The files setup suggests for the person to confirm: manifests on `commit`
/// whose version is the newest tag or the newest changelog heading. With them,
/// whether the project has a changelog.
pub fn suggest_version_files(folder: &Path, commit: &str) -> (Vec<String>, bool) {
    let changelog = changelog_at(folder, commit);
    let heading = changelog
        .as_ref()
        .and_then(|name| show_at(folder, commit, name))
        .and_then(|text| {
            let first = heading_versions(&text).next();
            first
        });
    let known: Vec<Version> = tag_versions(folder)
        .into_iter()
        .max()
        .into_iter()
        .chain(heading)
        .collect();
    let files = VERSION_MANIFESTS
        .iter()
        .filter(|name| {
            !known.is_empty()
                && show_at(folder, commit, name)
                    .and_then(|text| version_in(name, &text, &known))
                    .is_some_and(|version| known.contains(&version))
        })
        .map(|name| name.to_string())
        .collect();
    (files, changelog.is_some())
}

fn tag_versions(folder: &Path) -> Vec<Version> {
    git::text(folder, &["tag", "--list"])
        .unwrap_or_default()
        .lines()
        .filter_map(parse_version)
        .collect()
}

fn versions_at(folder: &Path, project: &ProjectSettings, commit: &str) -> Vec<Version> {
    let mut found = file_versions(folder, project, commit);
    if let Some(text) = changelog_at(folder, commit).and_then(|n| show_at(folder, commit, &n)) {
        found.extend(heading_versions(&text));
    }
    found
}

/// The versions in use: on main, in tags, and on approved branches that are
/// not in main yet.
pub fn taken_versions(
    home: &Path,
    copy: &CopyOf,
    project: &ProjectSettings,
    main: &str,
) -> Result<BTreeSet<Version>, String> {
    let folder = &copy.folder;
    let mut taken: BTreeSet<Version> = versions_at(folder, project, main).into_iter().collect();
    taken.extend(tag_versions(folder));
    let branches: BTreeSet<String> = load_runs(home, &copy.name)?
        .into_values()
        .flat_map(|r| r.stack.approved_branches)
        .collect();
    for branch in branches {
        let name = format!("refs/heads/{branch}");
        // A branch the person deleted holds no number.
        if !git::yes(folder, &["rev-parse", "--verify", "-q", &name]).map_err(said)? {
            continue;
        }
        let merged =
            git::yes(folder, &["merge-base", "--is-ancestor", &name, main]).map_err(said)?;
        if !merged {
            taken.extend(versions_at(folder, project, &name));
        }
    }
    Ok(taken)
}

/* ------------------------------------------------------------ the release */

/// One changelog bullet of one run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Bullet {
    pub run: u32,
    /// The entry's subheading, where the changelog uses them ("Added").
    pub section: String,
    pub text: String,
}

/// How to fill one noted place: `find` becomes `replace`, with the number
/// where `replace` says `{version}`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Fill {
    pub file: String,
    pub find: String,
    pub replace: String,
}

/// What the last commit writes.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Release {
    /// The new number; `None` in a project without versions, or one that
    /// collects changes under Unreleased.
    pub version: Option<String>,
    /// The new version heading like the project's others, with `{version}`.
    pub heading: String,
    pub bullets: Vec<Bullet>,
    pub fills: Vec<Fill>,
}

/// The agent's suggestion, with the number XSI worked out.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Suggestion {
    pub change: Bump,
    pub breaks: bool,
    pub why: String,
    pub release: Release,
}

/// The agent's `release.json`.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ReleaseFile {
    change: Option<Bump>,
    breaks: bool,
    why: String,
    heading: String,
    bullets: Vec<Bullet>,
    fills: Vec<Fill>,
}

/// Whether a heading below the title holds a year, as `## 2026-12-10` does.
fn dated_heading(line: &str) -> bool {
    line.starts_with("##")
        && line
            .split(|c: char| !c.is_ascii_digit())
            .any(|n| n.len() == 4 && (n.starts_with("19") || n.starts_with("20")))
}

fn unreleased_line(line: &str) -> bool {
    line.starts_with("##") && line.to_lowercase().contains("unreleased")
}

/// Whether main's changelog collects changes under an Unreleased heading.
fn has_unreleased(folder: &Path, commit: &str) -> bool {
    changelog_at(folder, commit)
        .and_then(|n| show_at(folder, commit, &n))
        .is_some_and(|text| text.lines().any(unreleased_line))
}

/// Ask one agent what kind of change the ticked runs are, and for the bullets
/// in the project's own style; XSI works out the number.
pub fn suggest_version(
    home: &Path,
    copy: &CopyOf,
    project: &ProjectSettings,
    plan: &ApprovalPlan,
    agent: &dyn RepairAgent,
    today: NaiveDate,
) -> Result<Suggestion, String> {
    let lock = approve_lock(&copy.folder);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let folder = &copy.folder;
    let runs = load_runs(home, &copy.name)?;
    check_on_stack(&runs, &plan.runs)?;
    let mut current = plan.main.clone();
    let mut listed = String::new();
    let mut noted: Vec<NeedsVersion> = Vec::new();
    for number in &plan.runs {
        let commits = runs[number].stack.commits();
        if let Applied::Clean(commit) = apply(folder, &current, &commits)? {
            current = commit;
        }
        let record = record_of(home, &copy.name, *number)?;
        let summary = record.summary.clone().unwrap_or_default();
        listed.push_str(&format!(
            "\nRun {number}: {}\nIts change: git diff {} {}\nBreaks something for existing users, as drafted: {} {}\nDrafted bullets:\n",
            record.idea.clone().unwrap_or_default(),
            commits.base,
            commits.head,
            if summary.breaks { "yes." } else { "no." },
            summary.breaks_how,
        ));
        for bullet in &summary.changelog {
            listed.push_str(&format!("- {bullet}\n"));
        }
        noted.extend(record.needs_version);
    }
    let places: String = noted
        .iter()
        .map(|n| format!("- {}: {} ({})\n", n.file, n.place, n.what))
        .collect();
    let scratch = Scratch::new(folder, &work_folder(copy, ".approve"), &current)?;
    copy_private_files(folder, &scratch.path, &project.private_files);
    let (done, failed) = agent.signals();
    let version = current_version(folder, project, &plan.main);
    let prompt = format!(
        "You were started by a program called XSI, not by a person. Nobody will answer questions, so decide yourself.

A person is approving these finished changes, together, as one release of this project. This folder holds main with them applied where they fit.
{listed}
The project's version on main: {}. Today is {today}.
Places that need the coming version:
{}
Change no file but the answer below, commit nothing and push nothing. Read the changelog, if there is one, and the changes.

Write {RELEASE_FILE} as JSON:
{{\"change\": \"major\", \"minor\" or \"patch\" for the biggest of the changes, \"breaks\": whether something breaks for existing users, \"why\": \"one sentence on why\", \"heading\": \"the new version heading written like the changelog's others, with {{version}} where the number goes and today's date in their format\", \"bullets\": [{{\"run\": <number>, \"section\": \"the subheading as the changelog writes it, or empty\", \"text\": \"one corrected bullet\"}}], \"fills\": [{{\"file\": \"<a noted file>\", \"find\": \"<text that is in it exactly once>\", \"replace\": \"<the same text with {{version}} where the number goes>\"}}]}}
Up to {BULLETS_PER_RUN} bullets a run, written for the people who use the project, in the changelog's tone, without the list marker. Say nothing that is not true of the change. Give one fill per noted place.
Then run, as a command by itself:
{done}
If you cannot, run instead:
{failed}",
        version.as_ref().map_or("none".to_string(), ToString::to_string),
        if places.is_empty() { "- none\n" } else { &places },
    );
    let path = scratch.path.clone();
    let _ = std::fs::remove_file(path.join(RELEASE_FILE));
    match agent.run(&path, &prompt, SUGGEST_LIMIT) {
        Outcome::Done => {}
        Outcome::Failed(why) => return Err(format!("The version agent could not: {why}")),
        Outcome::Crashed(why) => return Err(format!("The version agent stopped: {why}")),
        Outcome::Silent => return Err("The version agent went silent.".into()),
        Outcome::AtLimit { message, .. } => {
            return Err(format!(
                "The version agent reached its usage limit: {message}"
            ))
        }
        Outcome::Stopped => return Err("The version agent was stopped.".into()),
    }
    let incomplete = || format!("The version agent left no complete answer in {RELEASE_FILE}.");
    let file: ReleaseFile = std::fs::read_to_string(path.join(RELEASE_FILE))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .ok_or_else(incomplete)?;
    let change = file.change.ok_or_else(incomplete)?;
    if file.why.trim().is_empty() || file.bullets.is_empty() {
        return Err(incomplete());
    }
    check_bullets(&file.bullets, &plan.runs)?;
    let number = match version {
        Some(current) if !has_unreleased(folder, &plan.main) => {
            let taken = taken_versions(home, copy, project, &plan.main)?;
            Some(next_free(&current, change, &taken).to_string())
        }
        _ => None,
    };
    Ok(Suggestion {
        change,
        breaks: file.breaks,
        why: file.why.trim().to_string(),
        release: Release {
            version: number,
            heading: file.heading,
            bullets: file.bullets,
            fills: file.fills,
        },
    })
}

fn check_bullets(bullets: &[Bullet], runs: &[u32]) -> Result<(), String> {
    if bullets
        .iter()
        .any(|b| b.text.trim().is_empty() || b.text.trim().contains('\n'))
    {
        return Err("Each changelog bullet is one line of text.".into());
    }
    if let Some(b) = bullets.iter().find(|b| !runs.contains(&b.run)) {
        return Err(format!(
            "A bullet names run {}, which is not ticked.",
            b.run
        ));
    }
    if runs
        .iter()
        .any(|n| bullets.iter().filter(|b| b.run == *n).count() > BULLETS_PER_RUN)
    {
        return Err(format!("A run has more than {BULLETS_PER_RUN} bullets."));
    }
    Ok(())
}

/* ---------------------------------------------------------- the changelog */

/// A heading line like the newest one, with `{version}` and today's date.
fn heading_like(line: &str, today: NaiveDate) -> Option<String> {
    let (range, _) = find_versions(line).into_iter().next()?;
    let mut head = format!("{}{{version}}", &line[..range.start]);
    let mut rest = &line[range.end..];
    // The newest entry's prerelease does not carry over.
    if suffixed(line, range.end) {
        rest = rest.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || "-+.".contains(c));
    }
    if let Some(after) = rest.strip_prefix(']') {
        head.push(']');
        rest = after;
    }
    // A date right after keeps its place and style; a title after it goes.
    let gap = rest
        .find(|c: char| c.is_ascii_digit())
        .filter(|at| *at <= 5);
    if let Some(at) = gap {
        let tail = &rest[at..];
        let end = tail
            .find(|c: char| !(c.is_ascii_digit() || "-/.".contains(c)))
            .unwrap_or(tail.len());
        let old = &tail[..end];
        let style = [
            ("%Y-%m-%d", "-", true),
            ("%Y/%m/%d", "/", true),
            ("%d.%m.%Y", ".", false),
            ("%d/%m/%Y", "/", false),
        ]
        .iter()
        .find(|(_, sep, year_first)| {
            let parts: Vec<&str> = old.split(sep).collect();
            parts.len() == 3 && parts[if *year_first { 0 } else { 2 }].len() == 4
        });
        if let Some((format, _, _)) = style {
            head.push_str(&rest[..at]);
            head.push_str(&today.format(format).to_string());
            if tail[end..].starts_with(')') {
                head.push(')');
            }
        }
    }
    Some(head)
}

/// The bullets as blocks of lines, by section, in the order first named.
fn sections(bullets: &[Bullet]) -> Vec<(String, Vec<String>)> {
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for bullet in bullets {
        let section = bullet.section.trim().trim_start_matches('#').trim();
        let text = bullet.text.trim().to_string();
        match out
            .iter_mut()
            .find(|(s, _)| s.eq_ignore_ascii_case(section))
        {
            Some((_, lines)) => lines.push(text),
            None => out.push((section.to_string(), vec![text])),
        }
    }
    // Bullets with no subheading come first.
    out.sort_by_key(|(s, _)| !s.is_empty());
    out
}

/// The changelog with the release added: under Unreleased where it has that
/// heading, otherwise under a new heading above the newest one.
pub fn add_to_changelog(text: &str, release: &Release, today: NaiveDate) -> String {
    let end = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    let marker = lines
        .iter()
        .find_map(|l| ["- ", "* "].into_iter().find(|m| l.starts_with(m)))
        .unwrap_or("- ");
    let listed = |items: &[String]| -> Vec<String> {
        items.iter().map(|t| format!("{marker}{t}")).collect()
    };
    if let Some(start) = lines.iter().position(|l| unreleased_line(l)) {
        let level = |l: &str| l.len() - l.trim_start_matches('#').len();
        let top = level(&lines[start]);
        for (section, items) in sections(&release.bullets) {
            let stop = (start + 1..lines.len())
                .find(|i| (1..=top).contains(&level(&lines[*i])))
                .unwrap_or(lines.len());
            let own = (start + 1..stop).find(|i| {
                !section.is_empty()
                    && level(&lines[*i]) > top
                    && lines[*i]
                        .trim_start_matches('#')
                        .trim()
                        .eq_ignore_ascii_case(&section)
            });
            let mut add = listed(&items);
            let at = match own {
                // After the subsection's last written line.
                Some(own) => {
                    let next = (own + 1..stop)
                        .find(|i| lines[*i].starts_with('#'))
                        .unwrap_or(stop);
                    let last = (own..next)
                        .rev()
                        .find(|i| !lines[*i].trim().is_empty())
                        .unwrap_or(own);
                    if last == own {
                        add.insert(0, String::new());
                    }
                    last + 1
                }
                None => {
                    // A bullet with no subheading goes above the first one.
                    let stop = (start + 1..stop)
                        .find(|i| section.is_empty() && lines[*i].starts_with('#'))
                        .unwrap_or(stop);
                    let last = (start..stop)
                        .rev()
                        .find(|i| !lines[*i].trim().is_empty())
                        .unwrap_or(start);
                    if !section.is_empty() {
                        add.insert(0, String::new());
                        add.insert(0, format!("{} {section}", "#".repeat(top + 1)));
                        add.insert(0, String::new());
                    } else if last == start {
                        add.insert(0, String::new());
                    }
                    last + 1
                }
            };
            lines.splice(at..at, add);
        }
    } else {
        let newest = lines
            .iter()
            .position(|l| l.starts_with('#') && !find_versions(l).is_empty())
            // Entries headed by their date alone.
            .or_else(|| lines.iter().position(|l| dated_heading(l)))
            .or_else(|| lines.iter().position(|l| l.starts_with("## ")));
        let written = release.heading.trim();
        let fits = written.starts_with('#')
            && !written.contains('\n')
            && (release.version.is_none() || written.contains("{version}"));
        let heading = if fits {
            written.to_string()
        } else {
            newest
                .and_then(|i| heading_like(&lines[i], today))
                .unwrap_or_else(|| {
                    if release.version.is_some() {
                        format!("## {{version}} - {today}")
                    } else {
                        format!("## {today}")
                    }
                })
        };
        let heading = heading.replace(
            "{version}",
            release.version.as_deref().unwrap_or("Unreleased"),
        );
        let mut entry = vec![heading, String::new()];
        for (section, items) in sections(&release.bullets) {
            if !section.is_empty() {
                entry.push(format!("### {section}"));
                entry.push(String::new());
            }
            entry.extend(listed(&items));
            entry.push(String::new());
        }
        let at = newest.unwrap_or(lines.len());
        if at > 0 && !lines[at - 1].trim().is_empty() {
            entry.insert(0, String::new());
        }
        lines.splice(at..at, entry);
    }
    while lines.last().is_some_and(|l| l.trim().is_empty()) {
        lines.pop();
    }
    format!("{}{end}", lines.join(end))
}

/* --------------------------------------------------------- the last commit */

/// One place the last commit changed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PlaceChanged {
    pub file: String,
    pub what: String,
}

/// A file of the worktree that may be written: inside it, a plain file or
/// none yet, with no link on the way. Nothing is changed to find out.
fn writable(top: &Path, file: &str) -> Option<(String, PathBuf)> {
    let relative = safe_relative(file)?;
    let mut at = top.to_path_buf();
    let mut parts = relative.split('/').filter(|p| !p.is_empty()).peekable();
    while let Some(part) = parts.next() {
        at.push(part);
        let folder = parts.peek().is_some();
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if folder && meta.is_dir() => {}
            Ok(meta) if !folder && meta.is_file() => {}
            Err(e) if !folder && e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
    }
    Some((relative, at))
}

fn write(at: &Path, text: &str, file: &str) -> Result<(), String> {
    std::fs::write(at, text).map_err(|e| format!("{file} could not be written: {e}"))
}

/// A noted place the person has to fill.
fn by_hand(n: &NeedsVersion) -> String {
    format!("{}: {} ({})", n.file, n.place, n.what)
}

/// Write the entry and the number into `top`, the branch's worktree: the
/// places changed, and those that could not be filled.
fn write_release(
    top: &Path,
    project: &ProjectSettings,
    release: &Release,
    old: Option<&Version>,
    noted: &[NeedsVersion],
    today: NaiveDate,
) -> Result<(Vec<PlaceChanged>, Vec<String>), String> {
    let mut places = Vec::new();
    let mut unfilled = Vec::new();
    let changelog = changelog_at(top, "HEAD");
    let name = changelog
        .clone()
        .or_else(|| (project.changelog == ChangelogChoice::Start).then(|| "CHANGELOG.md".into()));
    let mut unreleased = false;
    let target = name.filter(|_| !release.bullets.is_empty()).and_then(|n| {
        let target = writable(top, &n);
        if target.is_none() {
            unfilled.push(format!(
                "{n}: it could not be written, so the entry was not added."
            ));
        }
        target
    });
    if let Some((name, at)) = target {
        let text = match &changelog {
            Some(_) => std::fs::read_to_string(&at)
                .map_err(|e| format!("{name} could not be read: {e}"))?,
            None => "# Changelog\n".to_string(),
        };
        unreleased = text.lines().any(unreleased_line);
        write(&at, &add_to_changelog(&text, release, today), &name)?;
        places.push(PlaceChanged {
            file: name,
            what: if unreleased {
                "The entry, under Unreleased".into()
            } else {
                "The new entry".into()
            },
        });
    }
    // With no number to write, every noted place is left for the person.
    let number = release.version.as_deref().and_then(parse_version);
    let (Some(old), Some(new), false) = (old, number, unreleased) else {
        unfilled.extend(noted.iter().map(by_hand));
        return Ok((places, unfilled));
    };
    for file in &project.version_files {
        let done = writable(top, file).and_then(|(name, at)| {
            let text = std::fs::read_to_string(&at).ok()?;
            Some((set_version(&name, &text, old, &new)?, name, at))
        });
        match done {
            Some((text, name, at)) => {
                write(&at, &text, &name)?;
                places.push(PlaceChanged {
                    file: name,
                    what: format!("Version {new}"),
                });
            }
            None => unfilled.push(format!("{file}: no version was found to change.")),
        }
    }
    let mut filled: BTreeSet<usize> = BTreeSet::new();
    for fill in &release.fills {
        let Some((name, at)) = writable(top, &fill.file) else {
            continue;
        };
        let Some(place) = (0..noted.len()).find(|i| {
            !filled.contains(i) && safe_relative(&noted[*i].file).as_ref() == Some(&name)
        }) else {
            continue;
        };
        let Ok(text) = std::fs::read_to_string(&at) else {
            continue;
        };
        if fill.find.is_empty()
            || text.matches(&fill.find).count() != 1
            || !fill.replace.contains("{version}")
        {
            continue;
        }
        let replace = fill.replace.replace("{version}", &new.to_string());
        write(&at, &text.replacen(&fill.find, &replace, 1), &name)?;
        filled.insert(place);
        places.push(PlaceChanged {
            file: name,
            what: format!("Version {new}: {}", noted[place].place),
        });
    }
    unfilled.extend(
        noted
            .iter()
            .enumerate()
            .filter(|(i, _)| !filled.contains(i))
            .map(|(_, n)| by_hand(n)),
    );
    Ok((places, unfilled))
}

/// The project's own version check, when its scripts or test map name one.
fn version_check(top: &Path) -> Option<String> {
    let names_it = |s: &str| s.contains("version") && (s.contains("check") || s.contains("verify"));
    let script = std::fs::read_to_string(top.join("package.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.get("scripts")?.as_object().cloned())
        .and_then(|scripts| scripts.keys().find(|k| names_it(k)).cloned());
    if let Some(script) = script {
        return Some(format!("npm run {script}"));
    }
    for name in ["check-versions", "check-version"] {
        for ext in ["mjs", "js", "cjs"] {
            if top.join("scripts").join(format!("{name}.{ext}")).is_file() {
                return Some(format!("node scripts/{name}.{ext}"));
            }
        }
    }
    let agents = std::fs::read_to_string(top.join("AGENTS.md")).ok()?;
    parse_test_map(&agents)
        .into_iter()
        .map(|row| row.run.trim().trim_matches('`').to_string())
        .find(|run| names_it(run) && !run.contains("&&"))
}

/// Commit just `files` of the worktree on its `HEAD`.
fn commit_files(top: &Path, files: &[String], message: &str) -> Result<String, String> {
    let index = std::env::temp_dir().join(format!(
        "xsi-approve-{}-{}.index",
        std::process::id(),
        crate::door::random_key()
    ));
    let options = Options::default().with_index(&index);
    let tree = (|| {
        git::git_with(top, &["read-tree", "HEAD"], &options).map_err(said)?;
        let mut add = vec!["add", "-f", "--"];
        add.extend(files.iter().map(String::as_str));
        git::git_with(top, &add, &options).map_err(said)?;
        git::text_with(top, &["write-tree"], &options).map_err(said)
    })();
    let _ = std::fs::remove_file(&index);
    git::text_with(
        top,
        &["commit-tree", &tree?, "-p", "HEAD", "-m", message],
        &identity(Options::default()),
    )
    .map_err(said)
}

/* ---------------------------------------------------------------- approve */

/// What one approval works with.
pub struct Approver<'a> {
    pub home: &'a Path,
    pub copy: &'a CopyOf,
    pub project: &'a ProjectSettings,
    /// The repair agent; `None` repairs nothing.
    pub agent: Option<&'a dyn RepairAgent>,
    pub repair_limit: Duration,
    /// A run is going: failed checks may be the two of them at once.
    pub run_going: bool,
    pub today: NaiveDate,
}

/// An approval that went through.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Approved {
    pub branch: String,
    pub commit: String,
    pub version: Option<String>,
    /// Every place the last commit changed.
    pub places: Vec<PlaceChanged>,
    /// Places that still need the number, by hand.
    pub unfilled: Vec<String>,
    pub repaired: Vec<u32>,
    pub dropped: Vec<FileReport>,
    pub unsure: Vec<String>,
    pub flaky: Vec<String>,
    /// The canvas boards each run's repair put back, for that run's notes.
    #[serde(skip)]
    pub boards: Vec<(u32, Vec<String>)>,
}

/// Why no branch was made.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotApproved {
    pub why: String,
    /// A check failed twice while a run was going: offer to try again after it.
    pub offer_after_run: bool,
}

impl From<String> for NotApproved {
    fn from(why: String) -> NotApproved {
        NotApproved {
            why,
            offer_after_run: false,
        }
    }
}

/// One approval of a project at a time: they share the second worktree.
fn approve_lock(folder: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let locks = LOCKS.get_or_init(Default::default);
    let mut locks = locks.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(locks.entry(folder.to_path_buf()).or_default())
}

/// A short-lived folder of Approve's own, beside the copies.
fn work_folder(copy: &CopyOf, kind: &str) -> PathBuf {
    copy.copies.join(kind).join(&copy.name)
}

/// Make the branch of `plan` with `release` as its last commit, and mark the
/// runs approved.
pub fn approve(
    a: &Approver,
    plan: &ApprovalPlan,
    release: &Release,
) -> Result<Approved, NotApproved> {
    let lock = approve_lock(&a.copy.folder);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let folder = &a.copy.folder;
    let runs = load_runs(a.home, &a.copy.name)?;
    check_on_stack(&runs, &plan.runs)?;
    check_bullets(&release.bullets, &plan.runs)?;
    let mut release = release.clone();
    // The entry reads in the order the runs go onto the branch.
    release
        .bullets
        .sort_by_key(|b| plan.runs.iter().position(|n| *n == b.run));
    let old = current_version(folder, a.project, &plan.main);
    if has_unreleased(folder, &plan.main) || old.is_none() {
        release.version = None;
    } else if let Some(old) = &old {
        let typed = release
            .version
            .clone()
            .ok_or_else(|| "Give the new version a number.".to_string())?;
        let taken = taken_versions(a.home, a.copy, a.project, &plan.main)?;
        release.version = Some(check_version(&typed, old, &taken)?.to_string());
    }

    let scratch = Scratch::new(folder, &work_folder(a.copy, ".approve"), &plan.main)?;
    let top = scratch.path.clone();
    copy_private_files(folder, &top, &a.project.private_files);
    let mut done = Approved::default();
    let mut current = plan.main.clone();
    for number in &plan.runs {
        current = one_commit(a, &runs, plan, *number, &current, &mut done)?;
    }

    let at = |commit: &str| -> Result<(), String> {
        cut_links_out(&top, &[commit])?;
        git::fill(&top, &["checkout", "-f", "-q", "--detach", commit]).map_err(said)?;
        Ok(())
    };
    at(&current)?;
    run_setup(&top, a.project)?;
    // Whatever setup rewrote goes back, so only the release is committed.
    at(&current)?;
    let mut noted = Vec::new();
    for number in &plan.runs {
        noted.extend(record_of(a.home, &a.copy.name, *number)?.needs_version);
    }
    let (places, unfilled) =
        write_release(&top, a.project, &release, old.as_ref(), &noted, a.today)?;
    let mut files: Vec<String> = places.iter().map(|p| p.file.clone()).collect();
    files.sort();
    files.dedup();
    if !files.is_empty() {
        let changed: Vec<guard::Changed> = files.iter().map(|f| guard::Changed::file(f)).collect();
        if let Some(broken) = guard::rules(&top, a.project, &changed).first() {
            return Err(format!("The last commit was not made: {}", broken.words()).into());
        }
        let numbers: Vec<String> = plan.runs.iter().map(u32::to_string).collect();
        let subject = match &release.version {
            Some(version) => format!("Version {version}"),
            None => "Changelog".to_string(),
        };
        let message = format!("{subject}\n\nXSI runs: {}.\n", numbers.join(", "));
        current = commit_files(&top, &files, &message)?;
        at(&current)?;
    }
    // The number may be in the changelog's heading alone.
    let numbered = release.version.is_some() && !places.is_empty();
    done.version = release.version.clone().filter(|_| numbered);
    done.places = places;
    done.unfilled = unfilled;

    if numbered {
        if let Some(command) = version_check(&top) {
            let settings = ProjectSettings {
                check_command: command.clone(),
                ..a.project.clone()
            };
            let result = run_checks(&top, &settings, &output_file(a, "version-check.txt"));
            if !result.passed() {
                return Err(format!(
                    "The project's version check (`{command}`) failed on the new branch."
                )
                .into());
            }
        }
    }
    check_the_branch(a, plan, &top, &mut done)?;

    done.branch = free_name(folder, &plan.branch)?;
    done.commit = current;
    let branch = format!("refs/heads/{}", done.branch);
    git::git(folder, &["update-ref", &branch, &done.commit, ""]).map_err(said)?;
    if let Err(why) = mark_approved(a, &plan.runs, &done) {
        let _ = git::git(folder, &["update-ref", "-d", &branch, &done.commit]);
        return Err(why.into());
    }
    Ok(done)
}

/// One run as one commit on `current`, repaired where it clashes.
fn one_commit(
    a: &Approver,
    runs: &BTreeMap<u32, RunFile>,
    plan: &ApprovalPlan,
    number: u32,
    current: &str,
    done: &mut Approved,
) -> Result<String, String> {
    let folder = &a.copy.folder;
    let commits = runs[&number].stack.commits();
    let files = match apply(folder, current, &commits)? {
        Applied::Clean(applied) => {
            let tree =
                git::text(folder, &["rev-parse", &format!("{applied}^{{tree}}")]).map_err(said)?;
            let message = message_of(folder, &commits)?;
            return git::text_with(
                folder,
                &["commit-tree", &tree, "-p", current, "-m", &message],
                &author_of(folder, &commits.head, Options::default())?,
            )
            .map_err(said);
        }
        Applied::AlreadyInMain => {
            return Err(format!(
                "Run {number} is in {} already.",
                a.copy.main_branch
            ))
        }
        Applied::Clash(files) => files,
    };
    let clashes = format!(
        "Run {number} does not fit: it clashes in {}",
        files.join(", ")
    );
    let Some(agent) = a.agent else {
        return Err(format!("{clashes}, and no agent could repair it."));
    };
    // The runs it was built on that are not going onto the branch.
    let left_out: Vec<RunCommits> = runs
        .iter()
        .filter(|(n, r)| {
            !plan.runs.contains(n)
                && !r.stack.head.is_empty()
                && r.stack.place != Place::InMain
                && git::yes(
                    folder,
                    &["merge-base", "--is-ancestor", &r.stack.head, &commits.base],
                )
                .unwrap_or(false)
        })
        .map(|(_, r)| r.stack.commits())
        .collect();
    let job = RepairJob {
        copy: a.copy,
        project: a.project,
        current,
        run: &commits,
        left_out: &left_out,
        worktree: work_folder(a.copy, ".approve-repair"),
        limit: a.repair_limit,
    };
    let repaired = repair::repair(&job, agent).map_err(|why| format!("{clashes}. {why}"))?;
    if !repaired.report.still_does_its_job {
        return Err(format!(
            "{clashes}, and little is left after its repair: {}",
            repaired.report.reason.trim()
        ));
    }
    done.repaired.push(number);
    done.dropped.extend(
        repaired
            .report
            .files
            .iter()
            .filter(|f| !f.dropped.trim().is_empty())
            .cloned(),
    );
    done.unsure.extend(repaired.report.unsure);
    done.boards.push((number, repaired.boards));
    Ok(repaired.commit)
}

fn output_file(a: &Approver, name: &str) -> PathBuf {
    a.home.join("projects").join(&a.copy.name).join(name)
}

/// The project's checks on the new branch, counting only new failures.
fn check_the_branch(
    a: &Approver,
    plan: &ApprovalPlan,
    top: &Path,
    done: &mut Approved,
) -> Result<(), NotApproved> {
    if a.project.check_command.trim().is_empty() {
        return Ok(());
    }
    let on_main: CheckResult = checks_on_main(a.home, a.copy, a.project, &plan.main)?;
    let output = output_file(a, "checks-approve.txt");
    let result = run_checks(top, a.project, &output);
    let found = new_failures(top, a.project, &result, &on_main, &output);
    done.flaky = found.flaky;
    if found.counted.is_empty() {
        return Ok(());
    }
    let mut why = format!(
        "Checks that pass on main failed twice on the new branch: {}.",
        found.counted.join(", ")
    );
    if a.run_going {
        why.push_str(" A run was going at the same time, which can do this: try again after it.");
    }
    Err(NotApproved {
        why,
        offer_after_run: a.run_going,
    })
}

/// The runs are approved, in `run.json` and the log. They stay on the stack
/// until they are in main.
fn mark_approved(a: &Approver, runs: &[u32], done: &Approved) -> Result<(), String> {
    let branch = &done.branch;
    let _held = stack_lock();
    let all = load_runs(a.home, &a.copy.name)?;
    // Rejected while the branch was being made: the press counts.
    check_on_stack(&all, runs)?;
    for number in runs {
        let mut run = all[number].clone();
        run.stack.approved = true;
        run.stack.approved_branches.push(branch.to_string());
        for (_, names) in done.boards.iter().filter(|(n, _)| n == number) {
            if let Some(line) = guard::boards_note(names) {
                if !run.stack.notes.contains(&line) {
                    run.stack.notes.push(line);
                }
            }
        }
        run.stack.notes.push(format!("Approved onto {branch}."));
        save_run(a.home, &a.copy.name, *number, &run)?;
    }
    for number in runs {
        // A run from before the log has no entry: the approval still counts.
        let _ = run_log::add_change(
            a.home,
            &a.copy.name,
            *number,
            ChangeKind::Approved,
            Some(branch),
            Utc::now(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(text: &str) -> Version {
        parse_version(text).unwrap()
    }

    fn day() -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 12, 18).unwrap()
    }

    #[test]
    fn the_next_number_follows_the_change_and_skips_taken_ones() {
        let taken: BTreeSet<Version> = [v("3.4.5"), v("3.5.0")].into();
        assert_eq!(next_free(&v("3.4.4"), Bump::Patch, &taken), v("3.4.6"));
        assert_eq!(next_free(&v("3.4.4"), Bump::Minor, &taken), v("3.6.0"));
        assert_eq!(next_free(&v("3.4.4"), Bump::Major, &taken), v("4.0.0"));
        assert_eq!(next_free(&v("1.2"), Bump::Patch, &taken), v("1.3"));
        assert_eq!(check_version("v3.4.9", &v("3.4.4"), &taken), Ok(v("3.4.9")));
        assert!(check_version("3.5.0", &v("3.4.4"), &taken).is_err());
        assert!(check_version("3.5", &v("3.4.4"), &taken).is_err());
        assert!(check_version("next", &v("3.4.4"), &taken).is_err());
    }

    #[test]
    fn dates_are_not_versions() {
        assert!(find_versions("## 2026-12-18").is_empty());
        assert!(find_versions("## 18.12.2026").is_empty());
        assert_eq!(find_versions("## [v1.2.3] - 18.12.2026").len(), 1);
    }

    #[test]
    fn only_the_projects_own_version_lines_change() {
        let set = |path: &str, text: &str| set_version(path, text, &v("1.0.0"), &v("1.1.0"));
        assert_eq!(
            set(
                "package-lock.json",
                "{\n  \"version\": \"1.0.0\",\n  \"packages\": {\n    \"\": {\n      \"version\": \"1.0.0\"\n    },\n    \"node_modules/a\": {\n      \"version\": \"1.0.0\"\n    }\n  }\n}\n",
            )
            .unwrap(),
            "{\n  \"version\": \"1.1.0\",\n  \"packages\": {\n    \"\": {\n      \"version\": \"1.1.0\"\n    },\n    \"node_modules/a\": {\n      \"version\": \"1.0.0\"\n    }\n  }\n}\n"
        );
        assert_eq!(
            set(
                "Cargo.toml",
                "[package]\nversion = \"0.9.0\"\n[dependencies.a]\nversion = \"1.0.0\"\n",
            )
            .unwrap(),
            "[package]\nversion = \"1.1.0\"\n[dependencies.a]\nversion = \"1.0.0\"\n"
        );
        assert_eq!(
            set(
                "Cargo.lock",
                "[[package]]\nname = \"me\"\nversion = \"1.0.0\"\n\n[[package]]\nname = \"a\"\nversion = \"1.0.0\"\nsource = \"registry\"\n",
            )
            .unwrap(),
            "[[package]]\nname = \"me\"\nversion = \"1.1.0\"\n\n[[package]]\nname = \"a\"\nversion = \"1.0.0\"\nsource = \"registry\"\n"
        );
        assert_eq!(
            set("README.md", "Node 18.0.0\r\nVersion 1.0.0\r\n").unwrap(),
            "Node 18.0.0\r\nVersion 1.1.0\r\n"
        );
        assert_eq!(set("VERSION", "0.9.0\n").unwrap(), "1.1.0\n");
        // A prerelease is left for the person.
        assert_eq!(set("VERSION", "1.0.0-beta.1\n"), None);
        assert_eq!(
            set("package.json", "{\n  \"version\": \"1.0.0-beta.1\"\n}\n"),
            None
        );
        assert_eq!(set("setup.cfg", "[metadata]\nversion = 1.0.0rc1\n"), None);
        assert_eq!(
            set("version.rb", "module A\n  V = \"1.0.0.pre\"\nend\n"),
            None
        );
        assert_eq!(
            set("README.md", "Get a-1.0.0.zip\n![v](v-1.0.0-blue)\n").unwrap(),
            "Get a-1.1.0.zip\n![v](v-1.1.0-blue)\n"
        );
        // A structured file with no line of its own is not searched.
        assert_eq!(set("package.json", "{\n  \"engine\": \"1.0.0\"\n}\n"), None);
    }

    #[test]
    fn free_text_gives_a_version_only_when_it_is_sure() {
        let readme = "Node 18.0.0\nVersion 1.0.0\n";
        assert_eq!(
            version_in("README.md", readme, &[v("1.0.0")]),
            Some(v("1.0.0"))
        );
        assert_eq!(version_in("README.md", readme, &[]), None);
        assert_eq!(version_in("README.md", readme, &[v("2.0.0")]), None);
        assert_eq!(version_in("VERSION", "1.0.0\n", &[]), Some(v("1.0.0")));
        assert_eq!(
            version_in("VERSION", "v1.2.0\n", &[v("1.3.0")]),
            Some(v("1.2.0"))
        );
    }

    #[test]
    fn a_prerelease_heading_leaves_its_suffix_behind() {
        assert_eq!(
            heading_like("## [2.0.0-rc.1] - 2026-12-01", day()).unwrap(),
            "## [{version}] - 2026-12-18"
        );
    }

    #[test]
    fn what_could_not_be_written_is_listed() {
        let top =
            std::env::temp_dir().join(format!("xsi-unwritable-{}", crate::door::random_key()));
        std::fs::create_dir_all(top.join("CHANGELOG.md")).unwrap();
        let project = ProjectSettings {
            changelog: ChangelogChoice::Start,
            ..Default::default()
        };
        let noted = [NeedsVersion {
            file: "a.md".into(),
            place: "the top".into(),
            what: "since".into(),
        }];
        let done = write_release(&top, &project, &release(None, ""), None, &noted, day());
        let _ = std::fs::remove_dir_all(&top);
        let (places, unfilled) = done.unwrap();
        assert!(places.is_empty());
        assert_eq!(
            unfilled,
            [
                "CHANGELOG.md: it could not be written, so the entry was not added.",
                "a.md: the top (since)",
            ]
        );
    }

    fn release(version: Option<&str>, heading: &str) -> Release {
        Release {
            version: version.map(str::to_string),
            heading: heading.into(),
            bullets: vec![
                Bullet {
                    run: 1,
                    section: "Added".into(),
                    text: "A thing.".into(),
                },
                Bullet {
                    run: 1,
                    section: String::new(),
                    text: "Another.".into(),
                },
            ],
            fills: Vec::new(),
        }
    }

    #[test]
    fn a_new_entry_goes_above_the_newest_in_its_style() {
        let text = "# Changelog\n\n## [1.0.0] - 01.12.2026 - First\n\n* Old.\n";
        assert_eq!(
            add_to_changelog(text, &release(Some("1.1.0"), ""), day()),
            "# Changelog\n\n## [1.1.0] - 18.12.2026\n\n* Another.\n\n### Added\n\n* A thing.\n\n## [1.0.0] - 01.12.2026 - First\n\n* Old.\n"
        );
        let given = add_to_changelog(text, &release(Some("1.1.0"), "## v{version} now"), day());
        assert!(given.contains("\n## v1.1.0 now\n"), "{given}");
    }

    #[test]
    fn a_new_entry_goes_above_the_newest_date_when_headings_hold_no_version() {
        let text = "# Changelog\n\n## About\n\nWords.\n\n## 2026-12-10\n\n- New.\n\n## 2026-11-01\n\n- Old.\n";
        let added = add_to_changelog(text, &release(None, ""), day());
        assert!(
            added.starts_with("# Changelog\n\n## About\n\nWords.\n\n## 2026-12-18\n"),
            "{added}"
        );
        assert!(added.contains("- A thing.\n\n## 2026-12-10\n"), "{added}");
    }

    #[test]
    fn an_unreleased_heading_takes_the_bullets() {
        let text = "# Changelog\r\n\r\n## Unreleased\r\n\r\n### Added\r\n\r\n- Before.\r\n\r\n## 1.0.0\r\n\r\n- Old.\r\n";
        assert_eq!(
            add_to_changelog(text, &release(None, ""), day()),
            "# Changelog\r\n\r\n## Unreleased\r\n\r\n- Another.\r\n\r\n### Added\r\n\r\n- Before.\r\n- A thing.\r\n\r\n## 1.0.0\r\n\r\n- Old.\r\n"
        );
    }
}
