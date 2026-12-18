//! How much of an agent's usage is left, and its own figure for a run, read
//! where its entry says: the JSON its status line is handed (saved by
//! `xsi.mjs save-status`), or its newest session file. XSI never works out a
//! price: a figure is shown only when the agent gives one.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use chrono::{DateTime, Utc};
use plan2code_app_lib::agents::Agent;
use serde_json::Value;

use crate::agent_entry::{unattended_for, UsageSource};
use crate::agent_runner::AgentJob;

/// One usage window, such as five hours or a week.
#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    pub name: String,
    pub used_percent: Option<f64>,
    pub resets_at: Option<DateTime<Utc>>,
}

/// The agent's own figure for the run.
#[derive(Clone, Debug, PartialEq)]
pub struct Figure {
    pub amount: f64,
    pub unit: String,
    /// The agent's list price, not what the person pays.
    pub is_list_price: bool,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Usage {
    pub windows: Vec<Window>,
    pub figure: Option<Figure>,
    /// Set when nothing could be read, in words the window can show.
    pub not_known: Option<String>,
}

fn not_known(words: &str) -> Usage {
    Usage {
        not_known: Some(words.to_string()),
        ..Usage::default()
    }
}

/// Where a step's status line saves what it is handed.
pub fn status_file(run_dir: &Path, step: &str) -> PathBuf {
    run_dir.join("usage").join(format!("{step}-status.json"))
}

fn settings_file(run_dir: &Path, step: &str) -> PathBuf {
    run_dir.join("usage").join(format!("{step}-settings.json"))
}

/// A path for a command line: forward slashes, which every shell and Node read.
fn command_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn fill(value: &Value, command: &str) -> Value {
    match value {
        Value::String(text) => Value::String(text.replace("{command}", command)),
        Value::Array(items) => Value::Array(items.iter().map(|v| fill(v, command)).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), fill(v, command)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// The arguments that make the agent save its status line data for this step,
/// writing the settings file they name. Nothing for any other kind, or when
/// the file cannot be written.
pub fn start_args(
    source: Option<&UsageSource>,
    tool: &Path,
    run_dir: &Path,
    step: &str,
) -> Vec<String> {
    let Some(source) = source.filter(|s| s.kind.as_deref() == Some("status-line")) else {
        return Vec::new();
    };
    let (Some(args), Some(settings)) = (&source.args, &source.settings) else {
        return Vec::new();
    };
    let command = format!(
        "node \"{}\" save-status \"{}\"",
        command_path(tool),
        command_path(&status_file(run_dir, step))
    );
    let file = settings_file(run_dir, step);
    let written = file
        .parent()
        .map(std::fs::create_dir_all)
        .is_some_and(|made| made.is_ok())
        && std::fs::write(&file, fill(settings, &command).to_string()).is_ok();
    if !written {
        return Vec::new();
    }
    args.iter()
        .map(|arg| arg.replace("{settings}", &command_path(&file)))
        .collect()
}

/// The value at a dotted path, found at the top or under any object or list
/// inside, so a wrapper around the data does not hide it.
fn find_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let direct = path.split('.').try_fold(value, |at, key| at.get(key));
    if direct.is_some() {
        return direct;
    }
    match value {
        Value::Object(map) => map.values().find_map(|v| find_path(v, path)),
        Value::Array(items) => items.iter().find_map(|v| find_path(v, path)),
        _ => None,
    }
}

fn time_at(value: &Value) -> Option<DateTime<Utc>> {
    if let Some(seconds) = value.as_f64() {
        return DateTime::from_timestamp(seconds as i64, 0);
    }
    DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// The windows and figure the source names, read from one JSON value; `None`
/// when none of them is there.
fn usage_in(source: &UsageSource, data: &Value) -> Option<Usage> {
    let mut usage = Usage::default();
    for (name, paths) in source.windows.iter().flatten() {
        let used = paths
            .used
            .as_deref()
            .and_then(|p| find_path(data, p))
            .and_then(Value::as_f64);
        let resets_at = paths
            .resets
            .as_deref()
            .and_then(|p| find_path(data, p))
            .and_then(time_at);
        if used.is_some() || resets_at.is_some() {
            usage.windows.push(Window {
                name: name.clone(),
                used_percent: used,
                resets_at,
            });
        }
    }
    if let Some(figure) = &source.figure {
        let amount = figure
            .amount
            .as_deref()
            .and_then(|p| find_path(data, p))
            .and_then(Value::as_f64);
        if let Some(amount) = amount {
            usage.figure = Some(Figure {
                amount,
                unit: figure.unit.clone().unwrap_or_default(),
                is_list_price: figure.list_price.unwrap_or(false),
            });
        }
    }
    (!usage.windows.is_empty() || usage.figure.is_some()).then_some(usage)
}

fn expand_home(folder: &str, home: &Path) -> PathBuf {
    match folder
        .strip_prefix("~/")
        .or_else(|| folder.strip_prefix("~\\"))
    {
        Some(rest) => home.join(rest),
        None if folder == "~" => home.to_path_buf(),
        None => PathBuf::from(folder),
    }
}

/// The newest `.jsonl` file under `folder` changed at or after `since`.
fn newest_session_file(folder: &Path, since: Option<SystemTime>) -> Option<PathBuf> {
    let mut best: Option<(SystemTime, PathBuf)> = None;
    let mut stack = vec![folder.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(changed) = meta.modified() else {
                continue;
            };
            if since.is_some_and(|since| changed < since) {
                continue;
            }
            if best.as_ref().is_none_or(|(t, _)| changed > *t) {
                best = Some((changed, path));
            }
        }
    }
    best.map(|(_, path)| path)
}

/// `read_usage` with everything named, so tests never read the real home.
pub fn read_usage_with(
    source: Option<&UsageSource>,
    run_dir: &Path,
    step: &str,
    since: Option<SystemTime>,
    home: &Path,
) -> Usage {
    let kind = source.and_then(|s| s.kind.as_deref());
    let source = match (source, kind) {
        (Some(source), Some("status-line" | "session-files")) => source,
        _ => return not_known("Not known: this agent does not say how much of its usage is left."),
    };
    if kind == Some("status-line") {
        let data = std::fs::read_to_string(status_file(run_dir, step))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        return data
            .and_then(|data| usage_in(source, &data))
            .unwrap_or_else(|| not_known("Not known yet: the agent has not reported its usage."));
    }
    let Some(folder) = source.folder.as_deref() else {
        return not_known("Not known: this agent's entry names no session folder.");
    };
    let Some(file) = newest_session_file(&expand_home(folder, home), since) else {
        return not_known("Not known: the agent left no session file to read.");
    };
    let text = std::fs::read_to_string(file).unwrap_or_default();
    text.lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find_map(|data| usage_in(source, &data))
        .unwrap_or_else(|| not_known("Not known: the agent's session file holds no usage."))
}

/// What is known of `agent`'s usage after `job`.
pub fn read_usage(agent: &Agent, job: &AgentJob) -> Usage {
    let part = unattended_for(agent);
    let home = std::env::home_dir().unwrap_or_default();
    read_usage_with(part.usage.as_ref(), &job.run_dir, &job.step, None, &home)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_entry::parse_unattended;
    use serde_json::json;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi-usage-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn shipped(id: &str) -> UsageSource {
        let file: Value =
            serde_json::from_str(include_str!("../../../src/launcher/agents.json")).unwrap();
        let entry = file["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == id)
            .unwrap();
        parse_unattended(&entry["unattended"]).usage.unwrap()
    }

    #[test]
    fn a_status_line_agent_gets_a_settings_file_that_saves_its_data() {
        let dir = temp_dir("status");
        let source = shipped("claude");
        let tool = dir.join("tools").join("xsi.mjs");
        let args = start_args(Some(&source), &tool, &dir, "build");
        assert_eq!(args.len(), 2);
        assert_eq!(args[0], "--settings");
        let settings: Value =
            serde_json::from_str(&std::fs::read_to_string(&args[1]).unwrap()).unwrap();
        let command = settings["statusLine"]["command"].as_str().unwrap();
        assert!(command.starts_with("node \""), "{command}");
        assert!(command.contains("xsi.mjs\" save-status \""), "{command}");
        assert!(command.ends_with("build-status.json\""), "{command}");
        assert!(!command.contains('\\'), "{command}");

        assert!(read_usage_with(Some(&source), &dir, "build", None, &dir)
            .not_known
            .unwrap()
            .starts_with("Not known yet"));
        std::fs::write(
            status_file(&dir, "build"),
            json!({
                "cost": { "total_cost_usd": 1.25 },
                "rate_limits": {
                    "five_hour": { "used_percentage": 42.0, "resets_at": 1_800_000_000 },
                    "seven_day": { "used_percentage": 7 }
                }
            })
            .to_string(),
        )
        .unwrap();
        let usage = read_usage_with(Some(&source), &dir, "build", None, &dir);
        assert_eq!(usage.not_known, None);
        assert_eq!(usage.windows.len(), 2);
        let five = usage
            .windows
            .iter()
            .find(|w| w.name == "five_hour")
            .unwrap();
        assert_eq!(five.used_percent, Some(42.0));
        assert_eq!(five.resets_at.unwrap().timestamp(), 1_800_000_000);
        let figure = usage.figure.unwrap();
        assert_eq!(
            (figure.amount, figure.unit.as_str(), figure.is_list_price),
            (1.25, "USD", true)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_session_files_agent_reads_its_newest_file() {
        let home = temp_dir("sessions");
        let source = shipped("codex");
        assert!(start_args(Some(&source), Path::new("t"), &home, "s").is_empty());
        assert!(read_usage_with(Some(&source), &home, "s", None, &home)
            .not_known
            .is_some());
        let day = home
            .join(".codex")
            .join("sessions")
            .join("2026")
            .join("12")
            .join("17");
        std::fs::create_dir_all(&day).unwrap();
        std::fs::write(day.join("old.jsonl"), "{}\n").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        let line = json!({ "type": "event_msg", "payload": { "type": "token_count",
            "rate_limits": { "primary": { "used_percent": 61.5, "resets_at": 1_800_000_100 },
                             "secondary": { "used_percent": 12.0, "resets_at": 1_800_500_000 } } } });
        std::fs::write(
            day.join("new.jsonl"),
            format!("{line}\n{{\"type\":\"other\"}}\n"),
        )
        .unwrap();
        let usage = read_usage_with(Some(&source), &home, "s", None, &home);
        assert_eq!(usage.not_known, None, "{usage:?}");
        let primary = usage.windows.iter().find(|w| w.name == "primary").unwrap();
        assert_eq!(primary.used_percent, Some(61.5));
        assert_eq!(usage.figure, None);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn anything_else_is_not_known_in_plain_words() {
        let dir = temp_dir("none");
        for source in [None, Some(shipped("devin")), Some(UsageSource::default())] {
            let usage = read_usage_with(source.as_ref(), &dir, "s", None, &dir);
            assert!(usage.windows.is_empty() && usage.figure.is_none());
            assert!(usage.not_known.unwrap().starts_with("Not known"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
