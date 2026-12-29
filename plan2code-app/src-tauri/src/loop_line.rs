//! The `Loop:` line under a task in a phase file: the mark for work the app
//! does itself after the phase's commit.
//!
//! `  - Loop: push and check[, start <workflow file>][, jobs: <name>[, <name>]]`
//!
//! A line that is meant as one and does not read is an error naming the task,
//! never a silent skip. Lines inside a fenced code block are examples.

/// One task that carries a `Loop:` line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoopTask {
    pub id: String,
    pub workflow: Option<String>,
    pub jobs: Vec<String>,
}

const PREFIX: &str = "  - Loop: ";
const ACTION: &str = "push and check";

/// Every task with a `Loop:` line, whatever its mark.
pub fn loop_tasks(phase_text: &str) -> Result<Vec<LoopTask>, String> {
    Ok(scan(phase_text)?
        .into_iter()
        .map(|(_, task)| task)
        .collect())
}

/// The ids of the `Loop:` tasks still marked `[ ]`: the only ones a phase may
/// leave open for the app.
pub fn open_loop_ids(phase_text: &str) -> Result<Vec<String>, String> {
    Ok(open_loop_tasks(phase_text)?
        .into_iter()
        .map(|task| task.id)
        .collect())
}

/// `open_loop_ids` with what each task's line asks for, in the file's order.
pub fn open_loop_tasks(phase_text: &str) -> Result<Vec<LoopTask>, String> {
    Ok(scan(phase_text)?
        .into_iter()
        .filter(|(mark, _)| *mark == ' ')
        .map(|(_, task)| task)
        .collect())
}

/// Each `Loop:` task with the mark in its checkbox.
fn scan(phase_text: &str) -> Result<Vec<(char, LoopTask)>, String> {
    let mut found: Vec<(char, LoopTask)> = Vec::new();
    let mut task: Option<(char, String)> = None;
    let mut fenced = false;
    for line in phase_text.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        if is_loop_line(trimmed) {
            let shown = line.trim();
            let Some((mark, id)) = &task else {
                return Err(format!("a Loop: line is not under a task: \"{shown}\""));
            };
            // The console's report check takes only ids of this shape.
            if !is_numbered(id) {
                return Err(format!(
                    "Task {id} cannot carry a Loop: line: only a task numbered like 2.4 can"
                ));
            }
            if found.iter().any(|(_, t)| &t.id == id) {
                return Err(format!(
                    "Task {id} has more than one Loop: line: \"{shown}\""
                ));
            }
            let parsed = line
                .strip_prefix(PREFIX)
                .and_then(|rest| parse(id, rest.trim_end()))
                .ok_or_else(|| {
                    format!("Task {id} has a Loop: line that does not read: \"{shown}\"")
                })?;
            found.push((*mark, parsed));
        } else if line.len() == trimmed.len() && !trimmed.is_empty() {
            // Anything at the margin ends the task above; a task line starts one.
            task = task_line(line);
        }
    }
    Ok(found)
}

/// A bullet that starts with "Loop:", however it is dressed: any of them is
/// meant as the mark, so one that does not read is refused, not skipped.
fn is_loop_line(trimmed: &str) -> bool {
    trimmed
        .strip_prefix(['-', '*', '+'])
        .map(|rest| rest.trim_start().trim_start_matches(['*', '_']))
        .and_then(|rest| rest.get(..5))
        .is_some_and(|start| start.eq_ignore_ascii_case("loop:"))
}

fn is_numbered(id: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    id.split_once('.')
        .is_some_and(|(phase, task)| digits(phase) && digits(task))
}

/// The mark and id of `- [ ] **Task 2.4:** Do it`.
fn task_line(line: &str) -> Option<(char, String)> {
    let rest = line.strip_prefix("- [")?;
    let mut chars = rest.chars();
    let mark = chars.next()?;
    let rest = chars.as_str().strip_prefix("] **Task ")?;
    let (id, _) = rest.split_once(':')?;
    Some((mark, id.to_string()))
}

/// What follows `Loop: `, or `None` when it is not exactly the documented shape.
fn parse(id: &str, text: &str) -> Option<LoopTask> {
    let mut rest = text.strip_prefix(ACTION)?;
    let mut workflow = None;
    if let Some(after) = rest.strip_prefix(", start ") {
        let end = after.find(',').unwrap_or(after.len());
        let file = &after[..end];
        if !is_workflow_file(file) {
            return None;
        }
        workflow = Some(file.to_string());
        rest = &after[end..];
    }
    let mut jobs = Vec::new();
    if let Some(after) = rest.strip_prefix(", jobs: ") {
        for name in after.split(',').map(str::trim) {
            // A part given after the jobs is out of order, not a job.
            if name.is_empty() || name.starts_with("start ") || name.starts_with("jobs:") {
                return None;
            }
            jobs.push(name.to_string());
        }
        rest = "";
    }
    rest.is_empty().then(|| LoopTask {
        id: id.to_string(),
        workflow,
        jobs,
    })
}

/// `^[A-Za-z0-9._-]+\.ya?ml$`
fn is_workflow_file(name: &str) -> bool {
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && [".yml", ".yaml"]
            .iter()
            .any(|end| name.len() > end.len() && name.ends_with(end))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn under_a_task(line: &str) -> String {
        format!("# Phase 7\n\n## Tasks\n\n- [ ] **Task 7.3:** Push it\n{line}\n")
    }

    fn task(workflow: Option<&str>, jobs: &[&str]) -> LoopTask {
        LoopTask {
            id: "7.3".into(),
            workflow: workflow.map(str::to_string),
            jobs: jobs.iter().map(|j| j.to_string()).collect(),
        }
    }

    #[test]
    fn the_two_documented_examples_read_word_for_word() {
        assert_eq!(
            loop_tasks(&under_a_task("  - Loop: push and check")),
            Ok(vec![task(None, &[])])
        );
        assert_eq!(
            loop_tasks(&under_a_task(
                "  - Loop: push and check, start app.yml, jobs: app"
            )),
            Ok(vec![task(Some("app.yml"), &["app"])])
        );
    }

    #[test]
    fn jobs_stand_alone_or_come_in_twos() {
        assert_eq!(
            loop_tasks(&under_a_task("  - Loop: push and check, jobs: app, web ")),
            Ok(vec![task(None, &["app", "web"])])
        );
        assert_eq!(
            loop_tasks(&under_a_task("  - Loop: push and check, start ci.yaml")),
            Ok(vec![task(Some("ci.yaml"), &[])])
        );
    }

    #[test]
    fn a_test_line_and_a_loop_line_live_under_one_task() {
        let text = under_a_task("  - Test: through the route\n\n  - Loop: push and check");
        assert_eq!(loop_tasks(&text), Ok(vec![task(None, &[])]));
    }

    #[test]
    fn a_phase_without_loop_lines_lists_nothing() {
        let text = "- [ ] **Task 1.1:** Say `  - Loop: push and check` in the docs\n\n```\n  - Loop: push and check\n```\n";
        assert_eq!(loop_tasks(text), Ok(vec![]));
    }

    #[test]
    fn only_tasks_still_open_are_the_apps_to_do() {
        let text = "- [x] **Task 1.1:** A\n  - Loop: push and check\n- [ ] **Task 1.2:** B\n  - Loop: push and check\n- [!] **Task 1.3:** C\n  - Loop: push and check\n";
        assert_eq!(loop_tasks(text).map(|t| t.len()), Ok(3));
        assert_eq!(open_loop_ids(text), Ok(vec!["1.2".to_string()]));
    }

    #[test]
    fn a_line_that_does_not_read_is_refused_with_the_task() {
        for line in [
            "  - Loop: push and chek",
            "  - Loop: push and check, jobs: ",
            "  - Loop: push and check, jobs: app,",
            "  - Loop: push and check, jobs: app, start app.yml",
            "  - Loop: push and check, start ../app.yml",
            "  - Loop: push and check, start app.json",
            "  - Loop: push and check, start .yml",
            "  - Loop: push and check and more",
            "  - loop: push and check",
            "    - Loop: push and check",
            "  - Loop:push and check",
            "  * Loop: push and check",
            "  - **Loop:** push and check",
        ] {
            let why = loop_tasks(&under_a_task(line)).expect_err(line);
            assert!(
                why.starts_with("Task 7.3 has a Loop: line"),
                "{line}: {why}"
            );
            assert!(why.contains(line.trim()), "{line}: {why}");
        }
        let twice = under_a_task("  - Loop: push and check\n  - Loop: push and check");
        assert!(loop_tasks(&twice)
            .expect_err("two lines")
            .starts_with("Task 7.3 has more than one Loop: line"));
    }

    #[test]
    fn only_a_task_numbered_like_2_4_can_carry_one() {
        for id in ["3.6a", "2.A", "1.2**"] {
            let text = format!("- [ ] **Task {id}:** A\n  - Loop: push and check\n");
            let why = loop_tasks(&text).expect_err(id);
            assert!(
                why.starts_with(&format!("Task {id} cannot carry a Loop: line")),
                "{why}"
            );
        }
        // Without a Loop: line such a task is none of this parser's business.
        assert_eq!(loop_tasks("- [ ] **Task 3.6a:** A\n"), Ok(vec![]));
    }

    #[test]
    fn a_loop_line_under_no_task_is_refused() {
        for text in [
            "## Notes\n\n  - Loop: push and check\n",
            "- [ ] **Task 1.1:** A\n\n## Phase Testing\n\n  - Loop: push and check\n",
            "- [ ] **Task 1.1:** A\n- [ ] Targeted: tests\n  - Loop: push and check\n",
        ] {
            let why = loop_tasks(text).expect_err(text);
            assert!(why.starts_with("a Loop: line is not under a task"), "{why}");
        }
    }
}
