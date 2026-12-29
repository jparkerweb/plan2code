//! XSI's rules file and the first prompt of each step. The rules ship inside
//! the program; for each run the model names (resolved from the agent's
//! strength rows, so no rule ever says "the strongest model") and the full
//! path of `xsi.mjs` are filled in and the result is written to the run's
//! folder. Every first prompt starts by naming that file, so nothing depends
//! on an agent's system prompt option.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use plan2code_app_lib::agents::Agent;
use plan2code_app_lib::loop_driver::Strength;
use plan2code_app_lib::models::StrengthRow;

use super::{shown, Step};
use crate::agent_runner::model_for;
use crate::settings::Strengths;

/// The rules, as shipped.
pub const RULES: &str = include_str!("../../rules/rules.md");
/// The filled-in rules' name in the run's folder.
pub const RULES_FILE: &str = "rules.md";

/// The strength a step starts on, from the project's mix.
pub fn strength_of(strengths: &Strengths, step: Step) -> Strength {
    match step {
        Step::Idea => strengths.idea,
        Step::Pathfinder => strengths.pathfinder,
        // The check for missed marks, its short step and the cut are
        // planning work.
        Step::Plan | Step::Marks | Step::Cut => strengths.plan,
        Step::Document => strengths.document,
        // Fixing what the checks found is building work.
        Step::Build | Step::Checks => strengths.build,
        Step::Finalize => strengths.finalize,
        Step::Repair => strengths.repair,
    }
}

/// The model each step and helper runs on, by name.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Models {
    pub idea: String,
    pub pathfinder: String,
    pub plan: String,
    pub document: String,
    pub build: String,
    pub review: String,
    pub finalize: String,
    pub repair: String,
    pub challenger: String,
}

/// Each strength of the mix as a model name from the agent's own rows.
pub fn resolve_models(
    agent: &Agent,
    rows: &BTreeMap<String, StrengthRow>,
    strengths: &Strengths,
) -> Result<Models, String> {
    let model = |strength: Strength| -> Result<String, String> {
        model_for(agent, rows, strength.word(), None).map(|(model, _)| model)
    };
    Ok(Models {
        idea: model(strengths.idea)?,
        pathfinder: model(strengths.pathfinder)?,
        plan: model(strengths.plan)?,
        document: model(strengths.document)?,
        build: model(strengths.build)?,
        review: model(strengths.review)?,
        finalize: model(strengths.finalize)?,
        repair: model(strengths.repair)?,
        challenger: model(strengths.challenger)?,
    })
}

/// The rules with every value filled in, or which mark was left.
pub fn fill_rules(tool: &Path, models: &Models) -> Result<String, String> {
    let values = [
        ("tool", shown(tool)),
        ("model_idea", models.idea.clone()),
        ("model_pathfinder", models.pathfinder.clone()),
        ("model_plan", models.plan.clone()),
        ("model_document", models.document.clone()),
        ("model_build", models.build.clone()),
        ("model_review", models.review.clone()),
        ("model_finalize", models.finalize.clone()),
        ("model_repair", models.repair.clone()),
    ];
    let mut text = RULES.to_string();
    for (name, value) in values {
        if value.trim().is_empty() {
            return Err(format!("The rules need a value for {name}."));
        }
        text = text.replace(&format!("{{{{{name}}}}}"), &value);
    }
    if let Some(at) = text.find("{{") {
        let left: String = text[at..].chars().take(40).collect();
        return Err(format!("The rules still hold a mark: {left}"));
    }
    Ok(text)
}

/// Write the filled-in rules to the run's folder (through a temporary file)
/// and return the file's full path.
pub fn write_rules(run_dir: &Path, text: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(run_dir).map_err(|e| e.to_string())?;
    let file = run_dir.join(RULES_FILE);
    let temp = run_dir.join(format!("{RULES_FILE}.tmp"));
    std::fs::write(&temp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, &file).map_err(|e| e.to_string())?;
    Ok(file)
}

/// What a step's first prompt holds besides the rules.
#[derive(Clone, Debug, Default)]
pub struct FirstPrompt {
    /// The filled-in rules file.
    pub rules: PathBuf,
    pub step: Option<Step>,
    /// The skill's `SKILL.md`, for a step that runs one.
    pub skill_file: Option<PathBuf>,
    /// `specs/<feature>`, once there is one.
    pub spec: Option<String>,
    pub note: String,
    pub off_limits: Vec<String>,
    /// On a second try: what went wrong the last time.
    pub retry: Option<String>,
    /// The step's own instructions.
    pub task: String,
}

fn step_name(step: Option<Step>) -> &'static str {
    match step {
        Some(Step::Idea) => "pick the idea this run builds",
        Some(Step::Pathfinder) => "Pathfinder",
        Some(Step::Plan) => "Plan",
        Some(Step::Marks) => "settle the marks XSI added to the list of answers",
        Some(Step::Document) => "Document",
        Some(Step::Cut) => "cut the plan to a first piece",
        Some(Step::Build) => "a phase of the loop",
        Some(Step::Checks) => "make the project's checks pass again",
        Some(Step::Finalize) => "Finalize",
        Some(Step::Repair) => "repair",
        None => "a step",
    }
}

/// The first prompt of a step.
pub fn first_prompt(p: &FirstPrompt) -> String {
    let mut out = format!(
        "Read the file \"{}\" before anything else, and follow it for the whole step.\n\nYour step: {}.\n",
        shown(&p.rules),
        step_name(p.step)
    );
    if let Some(skill) = &p.skill_file {
        out.push_str(&format!(
            "Then read \"{}\" and follow it, with the rules on top.\n",
            shown(skill)
        ));
    }
    match &p.spec {
        Some(spec) => out.push_str(&format!("The spec folder: {spec}/\n")),
        None if p.step == Some(Step::Pathfinder) => {
            out.push_str("Make exactly one new spec folder under specs/ for this idea.\n")
        }
        None => {}
    }
    let note = p.note.trim();
    out.push_str(&format!(
        "\nThe person's note: {}\n",
        if note.is_empty() { "none" } else { note }
    ));
    let sentences: Vec<&str> = p
        .off_limits
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if sentences.is_empty() {
        out.push_str("Off-limits, beyond the files XSI checks itself: nothing.\n");
    } else {
        out.push_str("Off-limits, beyond the files XSI checks itself (keep to these yourself):\n");
        for sentence in sentences {
            out.push_str(&format!("- {sentence}\n"));
        }
    }
    if let Some(why) = p.retry.as_deref().map(str::trim).filter(|w| !w.is_empty()) {
        out.push_str(&format!(
            "\nThis is another try of this step. The last try did not finish: {why}\nStart from what the files hold now and put that right.\n"
        ));
    }
    let task = p.task.trim();
    if !task.is_empty() {
        out.push_str(&format!("\n{task}\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use plan2code_app_lib::agents::CustomAgent;

    fn agent() -> Agent {
        Agent::Custom(CustomAgent {
            id: "pretend".into(),
            name: "Pretend agent".into(),
            command: "pretend".into(),
            args: vec!["{prompt}".into()],
            prompt: String::new(),
            bypass_args: vec![],
            model_args: vec![],
            models: vec![],
        })
    }

    fn rows() -> BTreeMap<String, StrengthRow> {
        [
            ("thrifty", "small-1"),
            ("balanced", "middle-2"),
            ("best", "large-3"),
        ]
        .into_iter()
        .map(|(word, model)| {
            (
                word.to_string(),
                StrengthRow {
                    model: model.into(),
                    effort: None,
                },
            )
        })
        .collect()
    }

    /// Names that must never stand in the shipped rules or a prompt.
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

    #[test]
    fn the_starting_mix_resolves_to_model_names() {
        let models = resolve_models(&agent(), &rows(), &Strengths::default()).unwrap();
        assert_eq!(models.idea, "large-3");
        assert_eq!(models.pathfinder, "large-3");
        assert_eq!(models.plan, "large-3");
        assert_eq!(models.review, "large-3");
        assert_eq!(models.challenger, "large-3");
        assert_eq!(models.repair, "large-3");
        assert_eq!(models.document, "middle-2");
        assert_eq!(models.build, "middle-2");
        assert_eq!(models.finalize, "middle-2");
        // A missing row is a reason, not a guess.
        let mut short = rows();
        short.remove("best");
        assert!(resolve_models(&agent(), &short, &Strengths::default()).is_err());
    }

    #[test]
    fn the_rules_fill_in_with_no_mark_left_and_name_no_agent() {
        let lower = RULES.to_lowercase();
        for name in AGENT_NAMES {
            assert!(!lower.contains(name), "the rules name {name}");
        }
        let models = resolve_models(&agent(), &rows(), &Strengths::default()).unwrap();
        let tool = Path::new("C:\\Users\\a b\\.plan2code\\xsi\\tools\\xsi.mjs");
        let text = fill_rules(tool, &models).unwrap();
        assert!(!text.contains("{{"), "a mark was left");
        assert!(!text.contains("}}"), "a mark was left");
        assert!(text.contains("node \"C:/Users/a b/.plan2code/xsi/tools/xsi.mjs\" done"));
        assert!(text.contains("node \"C:/Users/a b/.plan2code/xsi/tools/xsi.mjs\" failed"));
        assert!(text.contains("node \"C:/Users/a b/.plan2code/xsi/tools/xsi.mjs\" ask"));
        assert!(text.contains("| Review, triage and re-check | `large-3` |"));
        assert!(text.contains("| Document | `middle-2` |"));
        assert!(!text.to_lowercase().contains("strongest model"));
        for part in [
            "## The idea",
            "## Pathfinder",
            "## Plan",
            "## Document",
            "## A phase of the loop",
            "## Finalize",
            "## Repair",
            "needs-version.json",
            "a new package",
            "`AGENTS.md`, then the person's note",
            // NFR-1's six.
            "publishing or deploying anything",
            "contacting people",
            "spending money or opening accounts",
            "changing files outside this project folder",
            "using keys or passwords the person did not pick",
            "weakening a check",
            "never commit: XSI makes every commit",
        ] {
            assert!(text.contains(part), "the rules lack {part}");
        }
        // An empty value is refused rather than written.
        let empty = Models {
            review: String::new(),
            ..models
        };
        assert!(fill_rules(tool, &empty).is_err());
    }

    #[test]
    fn the_finalize_task_asks_for_the_account_and_groups_and_names_no_agent() {
        let task = crate::run::steps::finalize_task("share");
        let lower = task.to_lowercase();
        for name in AGENT_NAMES {
            assert!(!lower.contains(name), "the finalize task names {name}");
        }
        for key in [
            "\"different\"",
            "\"whereToLook\"",
            "\"groups\"",
            "\"summary\"",
            "\"versionPlaces\"",
        ] {
            assert!(task.contains(key), "the finalize task lacks {key}");
        }
        assert!(task.contains("at most 8 groups"));
        assert!(!task.contains("{{") && !task.contains("}}"));
    }

    #[test]
    fn the_rules_are_written_to_the_run_folder() {
        let dir = std::env::temp_dir().join(format!("xsi rules {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = write_rules(&dir, "the rules").unwrap();
        assert_eq!(file, dir.join(RULES_FILE));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "the rules");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_first_prompt_names_the_rules_first_then_the_step() {
        let prompt = first_prompt(&FirstPrompt {
            rules: PathBuf::from("C:\\runs\\4\\rules.md"),
            step: Some(Step::Plan),
            skill_file: Some(PathBuf::from("C:\\skills\\plan2code-1-plan\\SKILL.md")),
            spec: Some("specs/share-notes".into()),
            note: "I like small changes.".into(),
            off_limits: vec!["Never change the public API.".into(), " ".into()],
            retry: Some("the plan draft was not Complete.".into()),
            task: "Start from the plan draft Pathfinder left.".into(),
        });
        assert!(prompt.starts_with("Read the file \"C:/runs/4/rules.md\" before anything else"));
        for part in [
            "Your step: Plan.",
            "\"C:/skills/plan2code-1-plan/SKILL.md\"",
            "The spec folder: specs/share-notes/",
            "The person's note: I like small changes.",
            "- Never change the public API.",
            "The last try did not finish: the plan draft was not Complete.",
            "Start from the plan draft Pathfinder left.",
        ] {
            assert!(prompt.contains(part), "the prompt lacks {part}:\n{prompt}");
        }
        assert!(!prompt.contains("- \n"));
        let first = first_prompt(&FirstPrompt {
            rules: PathBuf::from("/r/rules.md"),
            step: Some(Step::Pathfinder),
            ..FirstPrompt::default()
        });
        assert!(first.contains("Make exactly one new spec folder under specs/"));
        assert!(first.contains("The person's note: none"));
        assert!(first.contains("Off-limits, beyond the files XSI checks itself: nothing."));
        assert!(!first.contains("another try"));
        let lower = first.to_lowercase();
        for name in AGENT_NAMES {
            assert!(!lower.contains(name), "the prompt names {name}");
        }
    }
}
