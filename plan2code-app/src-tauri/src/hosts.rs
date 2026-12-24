//! What the app knows about each code host: the command line tool it runs, the
//! argument lists, the exit codes and the wait times, read from one data file
//! (`src/launcher/hosts.json`) so another host is an entry, not code. A remote
//! no entry matches is `None`, and the loop then stops and asks.

use serde::Deserialize;

/// The copy built into the app.
const BAKED_HOSTS: &str = include_str!("../../../src/launcher/hosts.json");
const HOSTS_SCHEMA: u64 = 1;

/// One host's entry.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEntry {
    pub id: String,
    /// The host names a remote's address is matched against.
    #[serde(rename = "match")]
    pub hosts: Vec<String>,
    pub program: String,
    pub sign_in: Vec<String>,
    /// The command a person types to sign in; empty names none.
    #[serde(default)]
    pub sign_in_with: String,
    /// Where to get the tool, named when it is not there; empty names nowhere.
    #[serde(default)]
    pub install_from: String,
    pub exit: HostExit,
    pub commands: HostCommands,
    pub says: HostSays,
    /// The page listing a workflow's runs: an address pattern, not a command.
    pub runs_page: String,
    pub times: HostTimes,
    /// Extra variables for the tool. Never from the file; only tests set them.
    #[serde(skip)]
    pub env: Vec<(String, String)>,
}

/// The tool's exit codes.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostExit {
    pub ok: i32,
    pub failed: i32,
    pub canceled: i32,
    pub signed_out: i32,
    pub pending: i32,
}

/// Argument lists with `{branch}`, `{sha}`, `{file}`, `{run}`, `{pr}` and
/// `{remote}` in them, never a shell string. The workflow commands name the
/// repository the push goes to; a fork's pull request can live in another one.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCommands {
    pub hand_start: Vec<String>,
    pub run_list: Vec<String>,
    pub run_view: Vec<String>,
    pub pr_lookup: Vec<String>,
    pub pr_checks: Vec<String>,
}

/// Words in the tool's own message that tell a plain "there is none" from a
/// call that failed: both leave with the `failed` exit code.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSays {
    pub no_pull_request: String,
    pub no_checks: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTimes {
    /// How long a call that fails is tried again before the loop stops.
    pub retry_minutes: u64,
    /// How long a started run, or a pull request's checks, may take to show up.
    pub find_minutes: u64,
    pub poll_seconds: u64,
}

#[derive(Deserialize)]
struct HostsFile {
    schema: u64,
    hosts: Vec<HostEntry>,
}

/// The entries in one hosts.json text, or why it cannot be used.
pub fn parse_hosts(text: &str) -> Result<Vec<HostEntry>, String> {
    let file: HostsFile =
        serde_json::from_str(text).map_err(|e| format!("hosts.json does not read: {e}"))?;
    if file.schema != HOSTS_SCHEMA {
        return Err(format!(
            "hosts.json has schema {}, not {HOSTS_SCHEMA}",
            file.schema
        ));
    }
    for host in &file.hosts {
        if host.program.trim().is_empty() {
            return Err(format!("hosts.json names no program for {}", host.id));
        }
        let commands = &host.commands;
        let empty = [
            &host.sign_in,
            &commands.hand_start,
            &commands.run_list,
            &commands.run_view,
            &commands.pr_lookup,
            &commands.pr_checks,
        ]
        .iter()
        .any(|args| args.is_empty());
        if empty {
            return Err(format!("hosts.json has an empty command for {}", host.id));
        }
    }
    Ok(file.hosts)
}

/// A remote's address as `(host, path)`, the path without `.git`:
/// `https://github.com/owner/repo.git`, `ssh://git@github.com/owner/repo` and
/// `git@github.com:owner/repo.git` all give `("github.com", "owner/repo")`.
/// A folder on this machine is `None`.
fn split_remote(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let (host, path) = match url.split_once("://") {
        Some((scheme, rest)) => {
            if !matches!(scheme, "https" | "http" | "ssh" | "git") {
                return None;
            }
            rest.split_once('/')?
        }
        // The scp form; one letter before the colon is a Windows drive.
        None => url
            .split_once(':')
            .filter(|(host, _)| host.len() > 1 && !host.contains(['/', '\\']))?,
    };
    // A user name (or a token) before the host is never kept.
    let host = host.rsplit('@').next().unwrap_or(host);
    let host = host.split(':').next().unwrap_or(host).to_lowercase();
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!host.is_empty() && !path.is_empty()).then(|| (host, path.to_string()))
}

impl HostEntry {
    /// What to do when the tool is signed out, as the middle of a sentence.
    pub fn sign_in_step(&self) -> String {
        if self.sign_in_with.is_empty() {
            format!("sign in to {} in a terminal", self.program)
        } else {
            format!("run {} in a terminal", self.sign_in_with)
        }
    }
}

/// `sign_in_step` where only the program's name is at hand.
pub fn sign_in_step_for(program: &str) -> String {
    parse_hosts(BAKED_HOSTS)
        .ok()
        .and_then(|hosts| hosts.into_iter().find(|entry| entry.program == program))
        .map_or_else(
            || format!("sign in to {program} in a terminal"),
            |entry| entry.sign_in_step(),
        )
}

/// The entry for a remote's address, or `None` when no entry knows its host.
pub fn host_for_remote(url: &str) -> Option<HostEntry> {
    let (host, _) = split_remote(url)?;
    parse_hosts(BAKED_HOSTS)
        .ok()?
        .into_iter()
        .find(|entry| entry.hosts.iter().any(|name| name.to_lowercase() == host))
}

/// `github.com/owner/repo`, what `{remote}` in `runsPage` stands for.
pub fn remote_page(url: &str) -> Option<String> {
    split_remote(url).map(|(host, path)| format!("{host}/{path}"))
}

/// `args` with each `{name}` replaced by its value, inside an argument or as
/// the whole of it. One argument stays one argument, whatever the value holds.
pub fn fill(args: &[String], values: &[(&str, &str)]) -> Vec<String> {
    args.iter().map(|arg| fill_text(arg, values)).collect()
}

/// `fill` for one text. A value is never searched for another placeholder.
pub fn fill_text(text: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find('{') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let known = values.iter().find_map(|(name, value)| {
            let after = rest.strip_prefix('{')?.strip_prefix(name)?;
            Some((after.strip_prefix('}')?, *value))
        });
        match known {
            Some((after, value)) => {
                out.push_str(value);
                rest = after;
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shipped GitHub entry, for the tests that swap its program.
    fn github() -> HostEntry {
        parse_hosts(BAKED_HOSTS)
            .expect("the baked file parses")
            .remove(0)
    }

    #[test]
    fn the_baked_file_holds_github_with_every_command() {
        let entry = github();
        assert_eq!(
            (entry.id.as_str(), entry.program.as_str()),
            ("github", "gh")
        );
        assert_eq!(entry.exit.signed_out, 4);
        assert_eq!(entry.times.retry_minutes, 5);
        assert!(entry.env.is_empty());
        let commands = &entry.commands;
        let values = [
            ("branch", "feature/x"),
            ("file", "app.yml"),
            ("run", "7"),
            ("pr", "34"),
            ("remote", "github.com/a/b"),
        ];
        for args in [
            &commands.hand_start,
            &commands.run_list,
            &commands.run_view,
            &commands.pr_lookup,
            &commands.pr_checks,
        ] {
            let filled = fill(args, &values);
            assert_eq!(filled.len(), args.len());
            assert!(!filled.iter().any(|a| a.contains('{')), "{filled:?}");
        }
        assert_eq!(
            fill_text(
                &entry.runs_page,
                &[("remote", "github.com/a/b"), ("file", "app.yml")]
            ),
            "https://github.com/a/b/actions/workflows/app.yml"
        );
    }

    #[test]
    fn a_remote_is_matched_by_its_host_in_every_form() {
        for url in [
            "https://github.com/owner/repo.git",
            "https://github.com/owner/repo",
            "https://token@GitHub.com/owner/repo.git",
            "git@github.com:owner/repo.git",
            "git@github.com:owner/repo",
            "ssh://git@github.com:22/owner/repo.git",
        ] {
            assert_eq!(
                host_for_remote(url).map(|h| h.id).as_deref(),
                Some("github"),
                "{url}"
            );
            assert_eq!(
                remote_page(url).as_deref(),
                Some("github.com/owner/repo"),
                "{url}"
            );
        }
        for url in [
            "https://gitlab.com/owner/repo.git",
            "https://notgithub.com/owner/repo",
            "https://example.com/github.com/repo",
            "C:\\work\\remote.git",
            "/tmp/remote.git",
            "",
        ] {
            assert_eq!(host_for_remote(url), None, "{url}");
        }
    }

    #[test]
    fn a_file_that_cannot_be_used_is_refused() {
        let changed = |from: &str, to: &str| {
            assert!(BAKED_HOSTS.contains(from), "{from}");
            parse_hosts(&BAKED_HOSTS.replacen(from, to, 1))
        };
        assert!(changed("\"schema\": 1", "\"schema\": 2")
            .unwrap_err()
            .contains("schema 2"));
        assert!(changed("\"program\": \"gh\"", "\"program\": \" \"")
            .unwrap_err()
            .contains("no program"));
        assert!(changed("[\"auth\", \"status\"]", "\"auth status\"").is_err());
        assert!(changed("[\"auth\", \"status\"]", "[\"auth\", 1]").is_err());
        assert!(changed("[\"auth\", \"status\"]", "[]")
            .unwrap_err()
            .contains("empty command"));
        assert!(parse_hosts("not json").is_err());
    }

    #[test]
    fn filling_keeps_a_value_whole_and_never_reads_it_again() {
        let args = ["{pr}".to_string(), "--ref={branch}".into(), "{else}".into()];
        assert_eq!(
            fill(&args, &[("pr", "a b"), ("branch", "{pr}")]),
            ["a b", "--ref={pr}", "{else}"]
        );
    }
}
