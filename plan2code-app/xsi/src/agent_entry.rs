//! What differs between agents when nobody is watching: the optional
//! `unattended` part of an agent's entry. A built-in's part comes from the same
//! agent list `agents::agent_list()` reads (the installed copy, else the copy
//! built in); a person's own agent's part from `~/.plan2code/agents.json`.
//! An installed list from before XSI knows the agent but not this part: its
//! entry has no `unattended` key at all, and the part built in is used.
//! Every field is optional, and a part that cannot be read counts as missing,
//! so each caller falls back to its plain way.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use plan2code_app_lib::agents::{self, Agent};
use plan2code_app_lib::loop_driver;
use serde_json::Value;

/// The shipped agent list, as built into this program: the fallback when the
/// installed copy is missing or does not read (the same file the app bakes in).
const BAKED_AGENTS: &str = include_str!("../../../src/launcher/agents.json");

/// How to answer an agent's question about trusting the folder.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Trust {
    /// Arguments that skip the question.
    pub skip_args: Option<Vec<String>>,
    /// Texts that, all on screen at once, mean the question is showing.
    pub sees: Option<Vec<String>>,
    /// The key names that answer it (`down`, `enter`, a single character).
    pub keys: Option<Vec<String>>,
}

/// How the agent says it has reached its usage limit.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Limit {
    /// The texts it shows at the limit.
    pub messages: Option<Vec<String>>,
    /// Where the end time stands in the message: the words around `{time}`.
    pub reset_pattern: Option<String>,
}

/// Where one usage window is read: dotted paths into the JSON the agent gives.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WindowPaths {
    pub used: Option<String>,
    pub resets: Option<String>,
}

/// Where the agent's own figure for the run is read.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FigurePaths {
    pub amount: Option<String>,
    pub unit: Option<String>,
    /// The figure is the agent's list price, not what the person pays.
    pub list_price: Option<bool>,
}

/// Where used percentage, reset time and cost are read.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UsageSource {
    /// `status-line`, `session-files` or `none`.
    pub kind: Option<String>,
    /// `status-line`: the arguments that hand the agent a settings file
    /// (`{settings}` is its path).
    pub args: Option<Vec<String>>,
    /// `status-line`: the settings file's content (`{command}` is the command
    /// that saves what the agent passes it).
    pub settings: Option<Value>,
    /// `session-files`: the folder the agent keeps its session files in.
    pub folder: Option<String>,
    pub windows: Option<BTreeMap<String, WindowPaths>>,
    pub figure: Option<FigurePaths>,
}

/// One agent's `unattended` part. Every field may be missing.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Unattended {
    pub no_services_args: Option<Vec<String>>,
    pub read_only_args: Option<Vec<String>>,
    pub trust: Option<Trust>,
    pub limit: Option<Limit>,
    pub usage: Option<UsageSource>,
    pub tried_on_whole_runs: Option<bool>,
    /// The texts the agent shows when it will not start in a folder it does
    /// not trust yet.
    pub untrusted_messages: Option<Vec<String>>,
}

fn texts(value: Option<&Value>) -> Option<Vec<String>> {
    value?
        .as_array()?
        .iter()
        .map(|item| item.as_str().map(str::to_string))
        .collect()
}

fn text(value: Option<&Value>) -> Option<String> {
    value?.as_str().map(str::to_string)
}

fn object(value: Option<&Value>) -> Option<&serde_json::Map<String, Value>> {
    value?.as_object()
}

fn window_paths(value: &Value) -> Option<WindowPaths> {
    let value = value.as_object()?;
    Some(WindowPaths {
        used: text(value.get("used")),
        resets: text(value.get("resets")),
    })
}

impl Unattended {
    /// Whether the entry gives the agent a read-only way to start. The runner
    /// and the short test both go by this.
    pub fn has_read_only_args(&self) -> bool {
        self.read_only_args.as_ref().is_some_and(|a| !a.is_empty())
    }
}

/// The part as read from one entry's `unattended` value. A key that does not
/// have the right shape is left out; the rest still count.
pub fn parse_unattended(value: &Value) -> Unattended {
    let Some(part) = value.as_object() else {
        return Unattended::default();
    };
    let trust = object(part.get("trust")).map(|trust| Trust {
        skip_args: texts(trust.get("skipArgs")),
        sees: texts(trust.get("sees")),
        keys: texts(trust.get("keys")),
    });
    let limit = object(part.get("limit")).map(|limit| Limit {
        messages: texts(limit.get("messages")),
        reset_pattern: text(limit.get("resetPattern")),
    });
    let usage = object(part.get("usage")).map(|usage| UsageSource {
        kind: text(usage.get("kind")),
        args: texts(usage.get("args")),
        settings: usage.get("settings").filter(|s| s.is_object()).cloned(),
        folder: text(usage.get("folder")),
        windows: object(usage.get("windows")).map(|windows| {
            windows
                .iter()
                .filter_map(|(name, paths)| Some((name.clone(), window_paths(paths)?)))
                .collect()
        }),
        figure: object(usage.get("figure")).map(|figure| FigurePaths {
            amount: text(figure.get("amount")),
            unit: text(figure.get("unit")),
            list_price: figure.get("listPrice").and_then(Value::as_bool),
        }),
    });
    Unattended {
        no_services_args: texts(part.get("noServicesArgs")),
        read_only_args: texts(part.get("readOnlyArgs")),
        trust,
        limit,
        usage,
        tried_on_whole_runs: part.get("triedOnWholeRuns").and_then(Value::as_bool),
        untrusted_messages: texts(part.get("untrustedMessages")),
    }
}

/// The entry `id` names in an agent list's text; `builtin_only` keeps to the
/// shipped list's built-ins.
fn entry_in(text: &str, id: &str, builtin_only: bool) -> Option<Value> {
    let file: Value = serde_json::from_str(text).ok()?;
    file.get("agents")?
        .as_array()?
        .iter()
        .find(|entry| {
            entry.get("id").and_then(Value::as_str) == Some(id)
                && (!builtin_only || entry.get("kind").and_then(Value::as_str) == Some("builtin"))
        })
        .cloned()
}

/// The `unattended` part of the entry `id` names in an agent list's text, when
/// that entry has one.
fn part_in(text: &str, id: &str, builtin_only: bool) -> Option<Unattended> {
    entry_in(text, id, builtin_only)?
        .get("unattended")
        .map(parse_unattended)
}

/// `~/.plan2code/bin/agents.json`, where the installer puts the shipped list
/// (`PLAN2CODE_LAUNCHER_DIR` names another folder, as it does for the app).
fn installed_list_file() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("PLAN2CODE_LAUNCHER_DIR") {
        return Some(PathBuf::from(dir).join("agents.json"));
    }
    Some(
        std::env::home_dir()?
            .join(".plan2code")
            .join("bin")
            .join("agents.json"),
    )
}

/// The text of the list `agents::agent_list()` uses: the installed copy when
/// it reads as the app reads it, else the copy built in.
pub fn shipped_list_text(installed: Option<&Path>) -> String {
    installed
        .and_then(|file| std::fs::read_to_string(file).ok())
        .filter(|text| agents::parse_agent_list(text).is_ok())
        .unwrap_or_else(|| BAKED_AGENTS.to_string())
}

/// `unattended_for` with the two files named, so tests never read the real home.
pub fn unattended_from(agent: &Agent, shipped: &str, user_file: Option<&Path>) -> Unattended {
    let found = match agent {
        Agent::Builtin(entry) => {
            entry_in(shipped, &entry.id, true).and_then(|found| match found.get("unattended") {
                Some(part) => Some(parse_unattended(part)),
                // A list from before XSI: it knows the agent, not this part.
                // A list that carries the key, even empty, has the say.
                None => part_in(BAKED_AGENTS, &entry.id, true),
            })
        }
        Agent::Custom(custom) => user_file
            .and_then(|file| std::fs::read_to_string(file).ok())
            .and_then(|text| part_in(&text, &custom.id, false)),
    };
    found.unwrap_or_default()
}

/// The `unattended` part for `agent`, or an empty one.
pub fn unattended_for(agent: &Agent) -> Unattended {
    let shipped = shipped_list_text(installed_list_file().as_deref());
    unattended_from(agent, &shipped, agents::agents_file().as_deref())
}

/// Whether XSI may pick `agent`: it needs a strength mapping, or no step
/// would know which model to start it on.
pub fn can_use(agent: &Agent) -> Result<(), String> {
    if loop_driver::strength_rows_for(agent).is_empty() {
        return Err(format!(
            "{} has no models for Thrifty, Balanced and Best yet, so XSI cannot start it. Add a mapping in Plan2Code's Agents & models settings first.",
            agent.label()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use plan2code_app_lib::agents::{
        launch_spec, parse_agent_list, AgentEntry, CustomAgent, PermissionMode,
    };
    use serde_json::json;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi-entry-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn builtin(id: &str) -> Agent {
        Agent::Builtin(AgentEntry {
            id: id.into(),
            name: id.into(),
            kind: "builtin".into(),
            command: id.into(),
            prompt: "/plan2code".into(),
            args: vec![],
            bypass_args: vec![],
            helpers: false,
            model_args: vec![],
            install_url: None,
            install: Default::default(),
            install_dirs: Default::default(),
            note: None,
        })
    }

    fn custom(id: &str) -> Agent {
        Agent::Custom(CustomAgent {
            id: id.into(),
            name: "Mine".into(),
            command: "mine".into(),
            args: vec![],
            prompt: "go".into(),
            bypass_args: vec![],
            model_args: vec![],
            models: vec![],
        })
    }

    /// The shipped list with every `unattended` part taken out.
    fn without_unattended(text: &str) -> String {
        let mut file: Value = serde_json::from_str(text).unwrap();
        for entry in file["agents"].as_array_mut().unwrap() {
            entry.as_object_mut().unwrap().remove("unattended");
        }
        serde_json::to_string_pretty(&file).unwrap()
    }

    #[test]
    fn the_app_reads_the_list_the_same_with_the_new_part() {
        let with = parse_agent_list(BAKED_AGENTS).expect("the shipped list reads");
        let without = parse_agent_list(&without_unattended(BAKED_AGENTS)).unwrap();
        assert_eq!(with.builtins, without.builtins);
        assert_eq!(with.templates, without.templates);
        assert_eq!(with.warnings, without.warnings);
        assert!(with.warnings.is_empty(), "{:?}", with.warnings);
        // The parts are really there to be ignored.
        let file: Value = serde_json::from_str(BAKED_AGENTS).unwrap();
        let with_part = file["agents"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e.get("unattended").is_some())
            .count();
        assert_eq!(with_part, 3);
    }

    #[test]
    fn launch_lines_do_not_change_with_the_new_part() {
        let with = parse_agent_list(BAKED_AGENTS).unwrap();
        let without = parse_agent_list(&without_unattended(BAKED_AGENTS)).unwrap();
        let folder = std::env::temp_dir();
        for (a, b) in with.builtins.iter().zip(without.builtins.iter()) {
            for mode in [PermissionMode::Checked, PermissionMode::Bypass] {
                for (model, effort) in [(None, None), (Some("m1"), Some("high"))] {
                    assert_eq!(
                        launch_spec(a, &folder, model, effort, mode, "/plan2code"),
                        launch_spec(b, &folder, model, effort, mode, "/plan2code"),
                        "{} {mode:?} {model:?}",
                        a.id
                    );
                }
            }
        }
    }

    #[test]
    fn reads_the_shipped_parts() {
        let claude = unattended_from(&builtin("claude"), BAKED_AGENTS, None);
        assert_eq!(
            claude.no_services_args,
            Some(vec!["--strict-mcp-config".to_string()])
        );
        assert_eq!(
            claude.read_only_args,
            Some(
                [
                    "--permission-mode",
                    "dontAsk",
                    "--tools",
                    "Read,Grep,Glob,Bash",
                    "--allowedTools",
                    "Bash(node \"{tool}\" done *)",
                    "Bash(node \"{tool}\" failed *)"
                ]
                .map(String::from)
                .to_vec()
            )
        );
        let trust = claude.trust.clone().unwrap();
        assert_eq!(trust.keys, Some(vec!["down".into(), "enter".into()]));
        assert!(trust.skip_args.is_none());
        assert_eq!(claude.tried_on_whole_runs, Some(true));
        let usage = claude.usage.unwrap();
        assert_eq!(usage.kind.as_deref(), Some("status-line"));
        assert!(usage.windows.unwrap().contains_key("five_hour"));
        assert_eq!(usage.figure.unwrap().list_price, Some(true));

        let devin = unattended_from(&builtin("devin"), BAKED_AGENTS, None);
        assert_eq!(
            devin.trust.unwrap().skip_args,
            Some(vec!["--respect-workspace-trust".into(), "false".into()])
        );
        assert!(devin.no_services_args.is_none());
        assert_eq!(devin.tried_on_whole_runs, Some(true));
        assert!(devin.limit.unwrap().reset_pattern.is_none());

        let codex = unattended_from(&builtin("codex"), BAKED_AGENTS, None);
        assert!(codex.trust.is_none() && codex.read_only_args.is_none());
        assert_eq!(codex.tried_on_whole_runs, None);
        assert_eq!(codex.usage.unwrap().kind.as_deref(), Some("session-files"));
    }

    #[test]
    fn a_missing_or_unreadable_part_is_empty() {
        assert_eq!(
            unattended_from(&builtin("nobody"), BAKED_AGENTS, None),
            Unattended::default()
        );
        assert_eq!(
            unattended_from(&builtin("claude"), "not json", None),
            Unattended::default()
        );
        // A key of the wrong shape is left out; the others still count.
        let part = parse_unattended(&json!({
            "noServicesArgs": "--one",
            "readOnlyArgs": ["--ro", 4],
            "limit": { "messages": ["At the limit"], "resetPattern": 3 },
            "triedOnWholeRuns": "yes"
        }));
        assert_eq!(part.no_services_args, None);
        assert_eq!(part.read_only_args, None);
        let limit = part.limit.unwrap();
        assert_eq!(limit.messages, Some(vec!["At the limit".to_string()]));
        assert_eq!(limit.reset_pattern, None);
        assert_eq!(part.tried_on_whole_runs, None);
        assert_eq!(parse_unattended(&json!([1])), Unattended::default());
    }

    #[test]
    fn a_persons_own_agent_reads_from_their_agents_file() {
        let dir = temp_dir("custom");
        let file = dir.join("agents.json");
        std::fs::write(
            &file,
            json!({ "schema": 1, "agents": [
                { "id": "mine", "name": "Mine", "command": "mine",
                  "unattended": { "readOnlyArgs": ["--look-only"], "trust": { "skipArgs": ["--trusted"] } } }
            ]})
            .to_string(),
        )
        .unwrap();
        let part = unattended_from(&custom("mine"), BAKED_AGENTS, Some(&file));
        assert_eq!(part.read_only_args, Some(vec!["--look-only".to_string()]));
        // A built-in's part never comes from the person's file, nor theirs from the list.
        assert_eq!(
            unattended_from(&custom("claude"), BAKED_AGENTS, None),
            Unattended::default()
        );
        assert_eq!(
            unattended_from(&custom("other"), BAKED_AGENTS, Some(&file)),
            Unattended::default()
        );
        std::fs::write(&file, "{").unwrap();
        assert_eq!(
            unattended_from(&custom("mine"), BAKED_AGENTS, Some(&file)),
            Unattended::default()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_installed_list_wins_only_when_it_reads() {
        let dir = temp_dir("installed");
        let file = dir.join("agents.json");
        let own = json!({ "schema": 1, "agents": [
            { "id": "claude", "name": "C", "kind": "builtin", "command": "claude",
              "unattended": { "noServicesArgs": ["--installed"] } }
        ]})
        .to_string();
        std::fs::write(&file, &own).unwrap();
        let text = shipped_list_text(Some(&file));
        assert_eq!(
            unattended_from(&builtin("claude"), &text, None).no_services_args,
            Some(vec!["--installed".to_string()])
        );
        std::fs::write(&file, "{\"schema\":2}").unwrap();
        assert_eq!(shipped_list_text(Some(&file)), BAKED_AGENTS);
        assert_eq!(
            shipped_list_text(Some(&dir.join("gone.json"))),
            BAKED_AGENTS
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_installed_list_from_before_xsi_gets_the_part_built_in() {
        // The installed list knows the agent but has no `unattended` key: the
        // real-agent trial of Task 2.16 ran this way and used nothing of the part.
        let old = without_unattended(BAKED_AGENTS);
        assert!(!old.contains("unattended"));
        let built_in = unattended_from(&builtin("claude"), BAKED_AGENTS, None);
        assert!(built_in.read_only_args.is_some() && built_in.trust.is_some());
        assert_eq!(unattended_from(&builtin("claude"), &old, None), built_in);
        assert_eq!(
            unattended_from(&builtin("devin"), &old, None),
            unattended_from(&builtin("devin"), BAKED_AGENTS, None)
        );
        // Through the installed file, as XSI reads it.
        let dir = temp_dir("old-list");
        let file = dir.join("agents.json");
        std::fs::write(&file, &old).unwrap();
        let text = shipped_list_text(Some(&file));
        assert_eq!(text, old);
        assert_eq!(unattended_from(&builtin("claude"), &text, None), built_in);
        // A list that carries the key has the say, even when it is empty.
        let mut emptied: Value = serde_json::from_str(BAKED_AGENTS).unwrap();
        for entry in emptied["agents"].as_array_mut().unwrap() {
            if entry["id"] == "claude" {
                entry["unattended"] = json!({});
            }
        }
        assert_eq!(
            unattended_from(&builtin("claude"), &emptied.to_string(), None),
            Unattended::default()
        );
        // An agent the list does not know stays empty, and so does a person's own.
        assert_eq!(
            unattended_from(&builtin("nobody"), &old, None),
            Unattended::default()
        );
        assert_eq!(
            unattended_from(&custom("claude"), &old, None),
            Unattended::default()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// XSI's copy is a git worktree, and there the question names the
    /// repository, not the folder: the entry must see both.
    #[test]
    fn the_shipped_trust_texts_see_the_question_about_a_folder_and_a_repository() {
        let claude = unattended_from(&builtin("claude"), BAKED_AGENTS, None);
        let sees = claude.trust.and_then(|t| t.sees).expect("the texts");
        for shown in [
            "Do you trust the files in this folder? \u{276f} No, exit Yes, I trust this folder \
             Enter to confirm \u{b7} Esc to cancel",
            "Trust this repository? C:/git/project Opened from C:\\copies\\project \
             Files here can run code without asking. \u{276f} No, exit \
             Yes, I trust this repository enter to confirm \u{b7} esc to cancel",
        ] {
            let plain = crate::screen::match_form(shown);
            assert!(
                sees.iter()
                    .all(|s| plain.contains(&crate::screen::match_form(s))),
                "not seen: {shown}"
            );
        }
    }

    #[test]
    fn the_untrusted_messages_are_read_from_the_entry() {
        let claude = unattended_from(&builtin("claude"), BAKED_AGENTS, None);
        let messages = claude.untrusted_messages.expect("the texts are there");
        assert!(messages.iter().all(|m| !m.trim().is_empty()) && !messages.is_empty());
        // Missing elsewhere, and a wrong shape counts as missing.
        assert!(unattended_from(&builtin("codex"), BAKED_AGENTS, None)
            .untrusted_messages
            .is_none());
        assert!(
            parse_unattended(&json!({ "untrustedMessages": "not a list" }))
                .untrusted_messages
                .is_none()
        );
    }

    #[test]
    fn an_agent_without_a_strength_mapping_cannot_be_picked() {
        let why = can_use(&custom("unmapped")).unwrap_err();
        assert!(why.starts_with("Mine has no models"), "{why}");
    }
}
