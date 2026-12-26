//! One run of a project, from its goals to documented phases (Phase 7): its
//! record, XSI's rules and first prompts, the idea, the challenger and the
//! answers, and the driver that takes it step by step; its retries and its
//! endings (Phase 9).

pub mod answers;
pub mod ending;
pub mod idea;
pub mod infographic;
pub mod loop_host;
pub mod prompts;
pub mod record;
pub mod retry;
pub mod steps;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// XSI's own folder inside a project copy: the idea, the challenge files,
/// `needs-version.json`, temporary files.
pub const XSI_SPEC_DIR: &str = "specs/_xsi";

/// The steps of a run, in order. Build, Checks and Finalize are driven from Phase 8;
/// Repair belongs to the branch builder and is listed for its rules part and
/// its strength.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Step {
    Idea,
    Pathfinder,
    Plan,
    /// The check for missed marks between Plan and Document, and the short
    /// step it may lead to.
    Marks,
    Document,
    /// The one cut of a plan that came out too long.
    Cut,
    Build,
    /// The fix of new failures the project's checks found after the last
    /// phase (Task 8.6).
    Checks,
    Finalize,
    Repair,
}

impl Step {
    /// The word used in file names (`screens/<word>.raw`) and `run.json`.
    pub fn word(self) -> &'static str {
        match self {
            Step::Idea => "idea",
            Step::Pathfinder => "pathfinder",
            Step::Plan => "plan",
            Step::Marks => "marks",
            Step::Document => "document",
            Step::Cut => "cut",
            Step::Build => "build",
            Step::Checks => "checks",
            Step::Finalize => "finalize",
            Step::Repair => "repair",
        }
    }

    /// The installed skill the step runs, when it runs one.
    pub fn skill(self) -> Option<&'static str> {
        match self {
            Step::Pathfinder => Some("plan2code-0-pathfinder"),
            Step::Plan => Some("plan2code-1-plan"),
            Step::Document => Some("plan2code-2-document"),
            Step::Build => Some("plan2code-3-implement-review"),
            Step::Finalize => Some("plan2code-4-finalize"),
            _ => None,
        }
    }
}

/// `runs/<number>/` of a project.
pub fn run_dir(home: &Path, project: &str, number: u32) -> PathBuf {
    crate::rebuild::runs_folder(home, project).join(number.to_string())
}

/// Where the installed skills are: `~/.agents/skills/` unless a test names
/// another folder. Scripts are found as `loop_tools::skill_script()` finds
/// them: a list of places, the first file that exists wins.
#[derive(Clone, Debug, Default)]
pub struct Skills {
    /// Looked in first. Tests set it; XSI leaves it empty.
    pub root: Option<PathBuf>,
}

impl Skills {
    /// The folders a skill may be installed in, first first.
    fn roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        if let Some(root) = &self.root {
            roots.push(root.clone());
        }
        if let Some(home) = std::env::home_dir() {
            roots.push(home.join(".agents").join("skills"));
        }
        roots
    }

    /// The skill's `SKILL.md`, wherever it is installed, or its usual place
    /// when it is in none (the prompt still names a full path).
    pub fn skill_file(&self, skill: &str) -> PathBuf {
        let roots = self.roots();
        roots
            .iter()
            .map(|root| root.join(skill).join("SKILL.md"))
            .find(|file| file.is_file())
            .or_else(|| roots.first().map(|root| root.join(skill).join("SKILL.md")))
            .unwrap_or_else(|| PathBuf::from(skill).join("SKILL.md"))
    }

    /// One of a skill's own scripts (`pathfinder.mjs`, `specs.mjs`).
    pub fn script(&self, skill: &str, name: &str) -> Option<PathBuf> {
        self.roots()
            .into_iter()
            .map(|root| root.join(skill).join("scripts").join(name))
            .find(|path| path.is_file())
    }
}

/// How a read-only helper is told to word the reason it gives with `done`:
/// the command must stand by itself, so the reason holds no quotes and no
/// shell characters.
pub const PLAIN_REASON: &str = "Write the reason in plain words on one line: no double quotes, and none of | ; & < > or backticks.";

/// One labeled part of a helper's answer: `LABEL: value` or `LABEL 3: value`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Part {
    /// The label, in lowercase.
    pub label: String,
    pub number: Option<usize>,
    pub value: String,
}

/// The labeled parts of `text`, in order. A label counts at the start or
/// after a space, followed by an optional number and a colon.
pub fn labeled_parts(text: &str, labels: &[&str]) -> Vec<Part> {
    // ASCII only, so every byte stays where it was in `text`.
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    // (start of the label, start of its value, label, number)
    let mut found: Vec<(usize, usize, String, Option<usize>)> = Vec::new();
    for label in labels {
        let label = label.to_ascii_lowercase();
        let mut from = 0;
        while let Some(at) = lower[from..].find(&label).map(|i| i + from) {
            from = at + label.len();
            if at > 0 && !bytes[at - 1].is_ascii_whitespace() {
                continue;
            }
            let mut i = at + label.len();
            while i < bytes.len() && bytes[i] == b' ' {
                i += 1;
            }
            let digits = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let number = lower[digits..i].parse::<usize>().ok();
            if i < bytes.len() && bytes[i] == b':' {
                found.push((at, i + 1, label.clone(), number));
            }
        }
    }
    found.sort_by_key(|f| f.0);
    found
        .iter()
        .enumerate()
        .map(|(n, (_, value_at, label, number))| {
            let end = found.get(n + 1).map(|next| next.0).unwrap_or(text.len());
            Part {
                label: label.clone(),
                number: *number,
                value: text[*value_at..end].trim().to_string(),
            }
        })
        .collect()
}

/// A path as agents are told it: with forward slashes.
pub fn shown(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labeled_parts_are_found_in_order() {
        let parts = labeled_parts(
            "STRENGTH: strong ARGUMENT: the file is read twice (src/a.js: line). BETTER: none",
            &["strength", "argument", "better"],
        );
        let got: Vec<(&str, &str)> = parts
            .iter()
            .map(|p| (p.label.as_str(), p.value.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("strength", "strong"),
                ("argument", "the file is read twice (src/a.js: line)."),
                ("better", "none"),
            ]
        );
        let marks = labeled_parts("MARK 2: hard to undo MARK 10: a guess", &["mark"]);
        assert_eq!(marks[0].number, Some(2));
        assert_eq!(marks[1].number, Some(10));
        assert_eq!(marks[1].value, "a guess");
        // A label inside a word does not count.
        assert!(labeled_parts("trademark: x", &["mark"]).is_empty());
        // Letters that change length in lowercase do not move the parts.
        let wide = labeled_parts(
            "ARGUMENT: İstanbul is far BETTER: none",
            &["argument", "better"],
        );
        assert_eq!(wide[0].value, "İstanbul is far");
        assert_eq!(wide[1].value, "none");
    }
}
