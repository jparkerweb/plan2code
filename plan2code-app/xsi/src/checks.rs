//! The project's checks: run them, read which ones failed, run them on plain
//! main to know what was failing already, and count only the failures a run
//! brought in that fail a second time. Two rounds for one project never run
//! at once: in the trial that alone made checks fail for no reason.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use plan2code_app_lib::loop_tools;
use serde::{Deserialize, Serialize};

use crate::git;
use crate::project_copy::{place_for_file, run_setup, safe_relative, CopyOf, TEST_PLACEHOLDER};
use crate::settings::ProjectSettings;
use crate::store::{read_json, write_json, Stored};

/// The longest one round of checks may take.
pub const CHECKS_LIMIT: Duration = Duration::from_secs(60 * 60);
/// The failure named when the checks did not build or did not finish.
pub const NOT_BUILT: &str = "The checks did not build or did not finish";

/// One round of checks.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CheckResult {
    /// The checks built and ran to the end.
    pub built: bool,
    /// The names of the checks that failed; [`NOT_BUILT`] when they did not
    /// build, and the whole command when its runner is not one XSI reads.
    pub failures: Vec<String>,
    /// Everything the command printed (its last 200 KB).
    pub whole_output_file: PathBuf,
    /// Why the checks did not build, in plain words.
    pub problem: Option<String>,
    /// The command did not start, or ran out of time: says nothing about the
    /// code, so this round is never saved as main's.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unfinished: bool,
}

impl CheckResult {
    pub fn passed(&self) -> bool {
        self.built && self.failures.is_empty()
    }
}

/* ------------------------------------------------------------ one at once */

/// Held while one round of a project's checks runs.
pub fn check_lock(project: &ProjectSettings) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let locks = LOCKS.get_or_init(|| Mutex::new(BTreeMap::new()));
    let mut locks = locks.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(locks.entry(project.folder.clone()).or_default())
}

fn main_lock(project: &ProjectSettings) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let locks = LOCKS.get_or_init(|| Mutex::new(BTreeMap::new()));
    let mut locks = locks.lock().unwrap_or_else(|p| p.into_inner());
    Arc::clone(locks.entry(project.folder.clone()).or_default())
}

/* -------------------------------------------------------------- the round */

/// Run the project's check command in `folder`, writing its output to
/// `output_file`. No check command: nothing to run, and nothing failed.
pub fn run_checks(folder: &Path, project: &ProjectSettings, output_file: &Path) -> CheckResult {
    let command = project.check_command.trim();
    run_command(folder, project, command, output_file)
}

fn run_command(
    folder: &Path,
    project: &ProjectSettings,
    command: &str,
    output_file: &Path,
) -> CheckResult {
    let mut result = CheckResult {
        built: true,
        whole_output_file: output_file.to_path_buf(),
        ..CheckResult::default()
    };
    if command.is_empty() {
        write_output(output_file, "No check command is set for this project.\n");
        return result;
    }
    let lock = check_lock(project);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let run = loop_tools::quick_check(folder, command, CHECKS_LIMIT);
    write_output(output_file, &run.output);
    if run.ok {
        return result;
    }
    let Some(_) = run.code else {
        result.built = false;
        result.unfinished = true;
        result.failures = vec![NOT_BUILT.to_string()];
        result.problem = Some(format!(
            "`{command}` did not start, or did not finish within {} minutes.",
            CHECKS_LIMIT.as_secs() / 60
        ));
        return result;
    };
    let read = read_failures(&run.output);
    if read.not_built {
        result.built = false;
        result.failures = vec![NOT_BUILT.to_string()];
        result.problem = Some(format!(
            "`{command}` did not build: {}",
            last_lines(&run.output, 5)
        ));
    } else if read.names.is_empty() {
        result.failures = vec![command.to_string()];
    } else {
        result.failures = read.names;
    }
    result
}

fn write_output(file: &Path, text: &str) {
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(file, text);
}

fn last_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join(" / ")
}

/* ------------------------------------------------------ reading the names */

/// What the output says failed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Read {
    pub names: Vec<String>,
    /// The checks did not build (a compile error), so no name means anything.
    pub not_built: bool,
}

/// `text` without terminal color codes.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        if c != '\r' {
            out.push(c);
        }
    }
    out
}

/// A time at the end of a test line, such as ` (1.2ms)` or ` (5 ms)`.
fn without_time(name: &str) -> &str {
    let name = name.trim();
    if let Some(start) = name.rfind(" (") {
        let inside = &name[start + 2..];
        if inside.ends_with(')')
            && inside[..inside.len() - 1]
                .trim()
                .trim_end_matches("ms")
                .trim_end_matches('s')
                .trim()
                .parse::<f64>()
                .is_ok()
        {
            return name[..start].trim_end();
        }
    }
    name
}

/// The names of the failing checks in the output of node:test, Jest, Vitest,
/// pytest, cargo test or go test, and whether the checks did not build.
pub fn read_failures(output: &str) -> Read {
    let text = plain(output);
    let mut read = Read::default();
    let add = |name: &str, read: &mut Read| {
        let name = name.trim();
        if !name.is_empty() && !read.names.iter().any(|n| n == name) {
            read.names.push(name.to_string());
        }
    };
    let mut jest_file: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        // Compile and build failures.
        if trimmed.contains("error: could not compile")
            || trimmed.starts_with("error[E")
            || trimmed.ends_with("[build failed]")
            || trimmed.ends_with("[setup failed]")
        {
            read.not_built = true;
            continue;
        }
        // cargo test
        if let Some(rest) = trimmed.strip_prefix("test ") {
            if let Some(name) = rest.strip_suffix(" ... FAILED") {
                add(name, &mut read);
                continue;
            }
        }
        // go test
        if let Some(rest) = trimmed.strip_prefix("--- FAIL: ") {
            add(without_time(rest), &mut read);
            continue;
        }
        // pytest
        for word in ["FAILED ", "ERROR "] {
            if let Some(rest) = trimmed.strip_prefix(word) {
                if rest.contains("::") || rest.ends_with(".py") || rest.contains(".py ") {
                    let name = rest.split(" - ").next().unwrap_or(rest);
                    add(name, &mut read);
                }
            }
        }
        // Vitest's summary, and Jest's file line
        if let Some(rest) = trimmed.strip_prefix("FAIL ") {
            let rest = rest.trim();
            if rest.contains(" > ") {
                add(without_time(rest), &mut read);
            } else {
                jest_file = Some(rest.split_whitespace().next().unwrap_or(rest).to_string());
            }
            continue;
        }
        // Jest
        if let Some(rest) = trimmed.strip_prefix("● ") {
            if rest.trim() == "Test suite failed to run" {
                if let Some(file) = &jest_file {
                    add(file, &mut read);
                }
            } else if !rest.ends_with(':') {
                add(rest, &mut read);
            }
            continue;
        }
        // node:test, TAP
        if let Some(rest) = trimmed.strip_prefix("not ok ") {
            if let Some((_, name)) = rest.split_once(" - ") {
                let name = name.split(" # ").next().unwrap_or(name);
                add(name, &mut read);
            }
            continue;
        }
        // node:test, spec reporter
        if let Some(rest) = trimmed.strip_prefix("✖ ") {
            let rest = without_time(rest);
            if !rest.ends_with(':') && !rest.starts_with("fail ") {
                add(rest, &mut read);
            }
        }
    }
    read
}

/* --------------------------------------------------------- one check again */

/// The single-check command with `name` in place of [`TEST_PLACEHOLDER`],
/// quoted for the shell unless the command quotes it itself.
pub fn single_command(command: &str, name: &str) -> String {
    let Some(at) = command.find(TEST_PLACEHOLDER) else {
        return command.to_string();
    };
    let before = command[..at].chars().last();
    let quoted_by_command = matches!(before, Some('"') | Some('\''));
    let value = if quoted_by_command {
        let quote = before.unwrap_or('"');
        name.replace(quote, "")
    } else if cfg!(windows) {
        format!("\"{}\"", name.replace('"', ""))
    } else {
        format!("'{}'", name.replace('\'', "'\\''"))
    };
    format!(
        "{}{}{}",
        &command[..at],
        value,
        &command[at + TEST_PLACEHOLDER.len()..]
    )
}

/// The failures a run brought in.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NewFailures {
    /// Not failing on main, and failed again: these count.
    pub counted: Vec<String>,
    /// Failed once, then passed: for the log.
    pub flaky: Vec<String>,
}

/// The failures in `result` that are not in `on_main` and fail again: each by
/// itself with the project's single-check command, otherwise in a whole round.
pub fn new_failures(
    folder: &Path,
    project: &ProjectSettings,
    result: &CheckResult,
    on_main: &CheckResult,
    output_file: &Path,
) -> NewFailures {
    let candidates: Vec<String> = result
        .failures
        .iter()
        .filter(|name| !on_main.failures.contains(name))
        .cloned()
        .collect();
    let mut found = NewFailures::default();
    if candidates.is_empty() {
        return found;
    }
    let single = project.single_check_command.trim();
    let command = project.check_command.trim();
    let one_by_one = single.contains(TEST_PLACEHOLDER)
        && candidates
            .iter()
            .all(|name| name != NOT_BUILT && name != command);
    let mut whole_round = candidates;
    if one_by_one {
        // A rerun by itself is trusted only when it shows the check ran: a
        // single command that takes a file, not a test's name, fails with
        // "no tests found", and a name filter that matches nothing passes.
        let mut unsure = Vec::new();
        for name in whole_round {
            let again = run_command(folder, project, &single_command(single, &name), output_file);
            let printed = std::fs::read_to_string(output_file).unwrap_or_default();
            let command = single_command(single, &name);
            if again.built && again.failures.contains(&name) {
                found.counted.push(name);
            } else if again.passed() && names_the_check(&printed, &name, &command) {
                found.flaky.push(name);
            } else {
                unsure.push(name);
            }
        }
        whole_round = unsure;
    }
    if !whole_round.is_empty() {
        let again = run_checks(folder, project, output_file);
        for name in whole_round {
            if again.failures.contains(&name) {
                found.counted.push(name);
            } else {
                found.flaky.push(name);
            }
        }
    }
    found
}

/// Whether `output` names `name` outside the lines that only echo the
/// command: npm and pnpm print `> <script> <args>`, yarn `$ <script>`, and
/// Jest `Ran all test suites ... matching "<name>"`, so a filter that ran
/// nothing would still seem to name the check there.
fn names_the_check(output: &str, name: &str, command: &str) -> bool {
    plain(output).lines().any(|line| {
        let line = line.trim();
        !(line.starts_with("> ")
            || line.starts_with("$ ")
            || line.starts_with("Ran all test suites")
            || line.contains(command))
            && line.contains(name)
    })
}

/* ------------------------------------------------------------ plain main */

/// The last round of checks on plain main, with its commit.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MainChecks {
    pub commit: String,
    /// The check command it ran, so a changed command runs again.
    pub command: String,
    pub result: CheckResult,
}

impl Stored for MainChecks {
    const SCHEMA: u32 = 1;
}

pub fn checks_file(home: &Path, name: &str) -> PathBuf {
    home.join("projects").join(name).join("checks.json")
}

/// The short-lived second worktree checks on main run in.
pub fn main_checks_folder(copy: &CopyOf) -> PathBuf {
    copy.copies.join(".checks").join(&copy.name)
}

/// A short-lived worktree of the person's repository, removed when dropped.
pub struct Scratch {
    folder: PathBuf,
    pub path: PathBuf,
}

impl Scratch {
    /// A detached worktree at `path` on `commit`; anything left there by an
    /// earlier one is removed first.
    pub fn new(folder: &Path, path: &Path, commit: &str) -> Result<Scratch, String> {
        remove_worktree(folder, path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("{} could not be made: {e}", parent.display()))?;
        }
        git::git(
            folder,
            &[
                "worktree".as_ref(),
                "add".as_ref(),
                "--detach".as_ref(),
                "--force".as_ref(),
                path.as_os_str(),
                commit.as_ref(),
            ],
        )
        .map_err(|e| format!("A second copy could not be made: {e}"))?;
        Ok(Scratch {
            folder: folder.to_path_buf(),
            path: path.to_path_buf(),
        })
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        remove_worktree(&self.folder, &self.path);
    }
}

/// Remove the short-lived worktree at `path` and git's record of it, and
/// nothing else: never a `git worktree prune`, which would also drop the
/// person's own worktrees whose folders are away (an unplugged drive).
fn remove_worktree(folder: &Path, path: &Path) {
    let remove = || {
        git::git(
            folder,
            &[
                "worktree".as_ref(),
                "remove".as_ref(),
                "--force".as_ref(),
                "--force".as_ref(),
                path.as_os_str(),
            ],
        )
    };
    let _ = remove();
    if path.exists() {
        let _ = std::fs::remove_dir_all(path);
        // git removes the record of a worktree whose folder is gone.
        let _ = remove();
    }
}

/// Copy the picked private files from the person's folder into `to`, a fresh
/// worktree. Its checkout can hold folder links of its own, so each file is
/// placed through [`place_for_file`]: a file whose way runs through a link is
/// left out, never written through it.
pub fn copy_private_files(from: &Path, to: &Path, files: &[String]) {
    for file in files {
        let Some(relative) = safe_relative(file) else {
            continue;
        };
        let source = from.join(&relative);
        if !source.is_file() {
            continue;
        }
        if std::fs::symlink_metadata(to.join(&relative)).is_ok() {
            continue;
        }
        let Ok(target) = place_for_file(to, &relative) else {
            continue;
        };
        let _ = std::fs::copy(&source, &target);
    }
}

/// Save main's round in `checks.json`, unless it did not finish: the next
/// run then tries main again rather than taking it as not building.
fn save_on_main(
    file: &Path,
    main: &str,
    command: String,
    result: &CheckResult,
) -> Result<(), String> {
    if result.unfinished {
        return Ok(());
    }
    write_json(
        file,
        &MainChecks {
            commit: main.to_string(),
            command,
            result: result.clone(),
        },
    )
    .map_err(|e| e.to_string())
}

/// The checks on plain `main`: saved in `checks.json` and used again while
/// main and the check command stay the same. Run in a short-lived second
/// worktree after the setup command. `Err` when main does not build: the run
/// ends as Could not start.
pub fn checks_on_main(
    home: &Path,
    copy: &CopyOf,
    project: &ProjectSettings,
    main: &str,
) -> Result<CheckResult, String> {
    // A run and Approve may both ask: one of them makes the second copy.
    let lock = main_lock(project);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let file = checks_file(home, &copy.name);
    let command = project.check_command.trim().to_string();
    let saved: Option<MainChecks> = read_json(&file).ok().flatten();
    let result = match saved {
        Some(saved) if saved.commit == main && saved.command == command => saved.result,
        _ => {
            let result = if command.is_empty() {
                CheckResult {
                    built: true,
                    ..CheckResult::default()
                }
            } else {
                let scratch = Scratch::new(&copy.folder, &main_checks_folder(copy), main)?;
                copy_private_files(&copy.folder, &scratch.path, &project.private_files);
                run_setup(&scratch.path, project)
                    .map_err(|why| format!("Main could not be set up for its checks. {why}"))?;
                let output = home
                    .join("projects")
                    .join(&copy.name)
                    .join("checks-main.txt");
                run_checks(&scratch.path, project, &output)
            };
            save_on_main(&file, main, command, &result)?;
            result
        }
    };
    if !result.built {
        return Err(format!(
            "Main does not build, so nothing can be checked. {}",
            result.problem.clone().unwrap_or_default()
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_round_that_did_not_finish_is_never_saved_as_mains() {
        let dir = std::env::temp_dir().join(format!("xsi-unfinished-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let project = ProjectSettings {
            check_command: "node -e \"process.exit(0)\"".into(),
            ..ProjectSettings::default()
        };
        // A folder that is not there: the command cannot start.
        let result = run_checks(&dir.join("not here"), &project, &dir.join("out.txt"));
        assert!(result.unfinished && !result.built, "{result:?}");
        let file = dir.join("checks.json");
        save_on_main(&file, "abc", "x".into(), &result).unwrap();
        assert!(!file.exists(), "an unfinished round is not saved");
        // A round that ran is saved, and says nothing about finishing.
        let ran = run_checks(&dir, &project, &dir.join("out.txt"));
        assert!(ran.passed() && !ran.unfinished, "{ran:?}");
        save_on_main(&file, "abc", "x".into(), &ran).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(!text.contains("\"unfinished\""), "{text}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn names_are_read_from_each_common_runner() {
        let cargo =
            "test a::adds ... ok\ntest a::subtracts ... FAILED\n\nfailures:\n    a::subtracts\n";
        assert_eq!(read_failures(cargo).names, ["a::subtracts"]);
        let go = "=== RUN   TestAdd\n--- FAIL: TestAdd (0.00s)\nFAIL\n";
        assert_eq!(read_failures(go).names, ["TestAdd"]);
        let pytest = "=== short test summary info ===\nFAILED tests/test_a.py::test_add - assert 1 == 2\nERROR tests/test_b.py::test_x\n";
        assert_eq!(
            read_failures(pytest).names,
            ["tests/test_a.py::test_add", "tests/test_b.py::test_x"]
        );
        let jest = "FAIL src/a.test.js\n  ● math › adds\n\n    expect(1).toBe(2)\nFAIL src/b.test.js\n  ● Test suite failed to run\n";
        assert_eq!(read_failures(jest).names, ["math › adds", "src/b.test.js"]);
        let vitest = " FAIL  src/a.test.ts > math > adds\n";
        assert_eq!(read_failures(vitest).names, ["src/a.test.ts > math > adds"]);
        let tap = "TAP version 13\nnot ok 1 - adds two numbers\n  ---\nok 2 - subtracts\n";
        assert_eq!(read_failures(tap).names, ["adds two numbers"]);
        let spec = "\u{1b}[31m✖ adds two numbers (1.23ms)\u{1b}[39m\nℹ fail 1\n✖ failing tests:\n\n✖ adds two numbers (1.23ms)\n";
        assert_eq!(read_failures(spec).names, ["adds two numbers"]);
    }

    #[test]
    fn a_compile_error_is_no_build() {
        assert!(
            read_failures("error[E0425]: cannot find value `x`\nerror: could not compile `a`")
                .not_built
        );
        assert!(read_failures("FAIL\texample.com/a [build failed]").not_built);
        assert!(!read_failures("test a ... FAILED").not_built);
    }

    #[test]
    fn the_single_check_command_quotes_the_name() {
        let quoted = single_command("node --test --test-name-pattern=\"{test}\"", "adds two");
        assert_eq!(quoted, "node --test --test-name-pattern=\"adds two\"");
        let bare = single_command("cargo test {test} -- --exact", "a::b");
        if cfg!(windows) {
            assert_eq!(bare, "cargo test \"a::b\" -- --exact");
        } else {
            assert_eq!(bare, "cargo test 'a::b' -- --exact");
        }
    }
}
