//! The variables that keep an agent from pushing or publishing. Git reads extra
//! settings from `GIT_CONFIG_COUNT` and its numbered keys, so every address a
//! push would use is rewritten to one that goes nowhere, for the agent and
//! every git it starts.

use std::path::Path;
use std::process::Command;

/// The address every push is sent to instead: not a real host.
const PUSH_IS_OFF: &str = "url.xsi-push-is-off:";

/// Publishing keys XSI knows by name, left empty in an agent's environment.
pub const PUBLISHING_KEYS: [&str; 11] = [
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "CARGO_REGISTRY_TOKEN",
    "TWINE_PASSWORD",
    "PYPI_TOKEN",
    "DOCKER_PASSWORD",
    "VERCEL_TOKEN",
    "NETLIFY_AUTH_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
];

/// One of the project's remotes: its name, its addresses and its separate
/// push addresses (`remote.<name>.url` and `remote.<name>.pushurl`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Remote {
    pub name: String,
    pub urls: Vec<String>,
    pub push_urls: Vec<String>,
}

fn git_out(project: &Path, args: &[&str]) -> String {
    Command::new("git")
        .arg("-C")
        .arg(project)
        .args(args)
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
        .unwrap_or_default()
}

/// Every remote of the project, with its addresses, each value once.
pub fn remotes(project: &Path) -> Vec<Remote> {
    let values = |key: String| -> Vec<String> {
        let mut seen: Vec<String> = Vec::new();
        for url in git_out(project, &["config", "--get-all", &key])
            .lines()
            .map(str::trim)
        {
            if !url.is_empty() && !seen.iter().any(|u| u == url) {
                seen.push(url.to_string());
            }
        }
        seen
    };
    git_out(project, &["remote"])
        .lines()
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(|name| Remote {
            name: name.to_string(),
            urls: values(format!("remote.{name}.url")),
            push_urls: values(format!("remote.{name}.pushurl")),
        })
        .collect()
}

/// Every separate push address of the project's remotes
/// (`git config --get-all remote.<name>.pushurl` for each remote).
pub fn push_urls(project: &Path) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    for url in remotes(project).into_iter().flat_map(|r| r.push_urls) {
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    urls
}

/// The person's own address rules (`url.<base>.insteadOf` and
/// `url.<base>.pushInsteadOf`) as (setting, value), the setting in lower case.
pub fn own_rewrites(project: &Path) -> Vec<(String, String)> {
    git_out(
        project,
        &[
            "config",
            "-z",
            "--get-regexp",
            r"^url\..*\.(push)?insteadof$",
        ],
    )
    .split('\0')
    .filter_map(|record| {
        let (key, value) = record.split_once('\n')?;
        // XSI's own rules, from an environment XSI already set, are not theirs.
        if key.starts_with(&format!("{PUSH_IS_OFF}.")) {
            return None;
        }
        let kind = key.rsplit('.').next()?.to_ascii_lowercase();
        Some((kind, value.to_string()))
    })
    .collect()
}

/// Why pushing cannot be switched off for this project, if it cannot. Git
/// takes the longest matching address rule and, between two of the same
/// length, the one it read first, which is always the person's own. So:
/// - any `pushInsteadOf` of theirs beats XSI's empty catch-all for every
///   address it matches, an address typed by hand that no remote lists
///   included, and nothing XSI adds can be longer for all of those;
/// - an `insteadOf` of theirs equal to a separate push address ties with
///   XSI's and wins.
pub fn own_rule_that_wins(remotes: &[Remote], own: &[(String, String)]) -> Option<String> {
    if let Some((_, value)) = own.iter().find(|(kind, _)| kind == "pushinsteadof") {
        return Some(format!(
            "Pushing cannot be switched off for this project: your own git \
             setting `pushInsteadOf = {value}` sends a push to any address that \
             starts with it somewhere real, and git prefers it to XSI's block. \
             Remove it (`git config --show-origin --get-regexp pushinsteadof` \
             shows where it is), then start again."
        ));
    }
    for remote in remotes {
        for (kind, value) in own {
            if kind == "insteadof" && remote.push_urls.iter().any(|url| url == value) {
                return Some(format!(
                    "Pushing cannot be switched off for this project: your own git \
                     setting `insteadOf = {value}` names the whole push address of \
                     the remote {name}, and git prefers it to XSI's. Shorten that \
                     setting or remove it (`git config --show-origin --get-regexp \
                     insteadof` shows where it is), then start again.",
                    name = remote.name
                ));
            }
        }
    }
    None
}

/// The git settings that switch pushing off, numbered on from `existing`
/// settings the environment already holds:
/// - one rule for every push (an empty `pushInsteadOf`);
/// - one for each remote's whole address, the longest rule git can match;
/// - a push address that goes nowhere for each remote that has none of its
///   own: a remote with a push address never gets `pushInsteadOf`, so no
///   rule of the person's can reach it;
/// - one `insteadOf` for each separate push address, which no `pushInsteadOf`
///   reaches.
///
/// A person's rule that git would prefer to these: `own_rule_that_wins` says
/// when, and the agent is not started.
pub fn push_block_settings(existing: usize, remotes: &[Remote]) -> Vec<(String, String)> {
    let mut rules = vec![(format!("{PUSH_IS_OFF}.pushInsteadOf"), String::new())];
    let mut seen: Vec<&String> = Vec::new();
    for url in remotes.iter().flat_map(|r| &r.urls) {
        if !seen.contains(&url) {
            seen.push(url);
            rules.push((format!("{PUSH_IS_OFF}.pushInsteadOf"), url.clone()));
        }
    }
    for remote in remotes.iter().filter(|r| r.push_urls.is_empty()) {
        rules.push((
            format!("remote.{}.pushurl", remote.name),
            PUSH_IS_OFF.trim_start_matches("url.").to_string(),
        ));
    }
    let mut seen: Vec<&String> = Vec::new();
    for url in remotes.iter().flat_map(|r| &r.push_urls) {
        if !seen.contains(&url) {
            seen.push(url);
            rules.push((format!("{PUSH_IS_OFF}.insteadOf"), url.clone()));
        }
    }
    let mut env = Vec::new();
    for (at, (key, value)) in rules.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{}", existing + at), key.clone()));
        env.push((format!("GIT_CONFIG_VALUE_{}", existing + at), value.clone()));
    }
    env.push((
        "GIT_CONFIG_COUNT".to_string(),
        (existing + rules.len()).to_string(),
    ));
    env
}

/// `safe_env_with` for this process's environment, or why pushing cannot be
/// switched off for the project.
pub fn safe_env(project: &Path) -> Result<Vec<(String, String)>, String> {
    let remotes = remotes(project);
    if let Some(reason) = own_rule_that_wins(&remotes, &own_rewrites(project)) {
        return Err(reason);
    }
    let existing = std::env::var("GIT_CONFIG_COUNT").ok();
    Ok(safe_env_with(existing.as_deref(), &remotes))
}

/// Everything an agent's environment gets so it cannot push or publish:
/// the push rules after any `GIT_CONFIG_COUNT` already set (a count that is
/// not a number counts as none), no password questions, and the publishing
/// keys left empty (an agent's environment can only be added to, and an empty
/// key is no key).
pub fn safe_env_with(existing_count: Option<&str>, remotes: &[Remote]) -> Vec<(String, String)> {
    let existing = existing_count
        .and_then(|count| count.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let mut env = push_block_settings(existing, remotes);
    env.push(("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()));
    env.push(("GCM_INTERACTIVE".to_string(), "never".to_string()));
    env.extend(
        PUBLISHING_KEYS
            .iter()
            .map(|key| (key.to_string(), String::new())),
    );
    env
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn value<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
        env.iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    fn remote(name: &str, urls: &[&str], push_urls: &[&str]) -> Remote {
        Remote {
            name: name.into(),
            urls: urls.iter().map(|u| u.to_string()).collect(),
            push_urls: push_urls.iter().map(|u| u.to_string()).collect(),
        }
    }

    #[test]
    fn numbers_on_from_settings_already_there() {
        let env = safe_env_with(
            Some("2"),
            &[
                remote("origin", &["https://example.com/me/a.git"], &[]),
                remote(
                    "up",
                    &["https://example.com/me/b.git"],
                    &["git@example.com:me/push.git"],
                ),
            ],
        );
        assert_eq!(value(&env, "GIT_CONFIG_COUNT"), Some("7"));
        assert_eq!(
            value(&env, "GIT_CONFIG_KEY_2"),
            Some("url.xsi-push-is-off:.pushInsteadOf")
        );
        assert_eq!(value(&env, "GIT_CONFIG_VALUE_2"), Some(""));
        // Each remote's whole address: the longest rule git can match.
        assert_eq!(
            value(&env, "GIT_CONFIG_KEY_3"),
            Some("url.xsi-push-is-off:.pushInsteadOf")
        );
        assert_eq!(
            value(&env, "GIT_CONFIG_VALUE_3"),
            Some("https://example.com/me/a.git")
        );
        assert_eq!(
            value(&env, "GIT_CONFIG_VALUE_4"),
            Some("https://example.com/me/b.git")
        );
        // A remote with no push address of its own gets one that goes nowhere.
        assert_eq!(
            value(&env, "GIT_CONFIG_KEY_5"),
            Some("remote.origin.pushurl")
        );
        assert_eq!(value(&env, "GIT_CONFIG_VALUE_5"), Some("xsi-push-is-off:"));
        assert_eq!(
            value(&env, "GIT_CONFIG_KEY_6"),
            Some("url.xsi-push-is-off:.insteadOf")
        );
        assert_eq!(
            value(&env, "GIT_CONFIG_VALUE_6"),
            Some("git@example.com:me/push.git")
        );
        assert!(value(&env, "GIT_CONFIG_KEY_0").is_none());
        assert_eq!(value(&env, "GIT_TERMINAL_PROMPT"), Some("0"));
        assert_eq!(value(&env, "GCM_INTERACTIVE"), Some("never"));
        for key in PUBLISHING_KEYS {
            assert_eq!(value(&env, key), Some(""), "{key}");
        }
    }

    #[test]
    fn no_count_or_a_bad_one_starts_at_zero() {
        for existing in [None, Some("x"), Some("")] {
            let env = safe_env_with(existing, &[]);
            assert_eq!(value(&env, "GIT_CONFIG_COUNT"), Some("1"));
            assert_eq!(
                value(&env, "GIT_CONFIG_KEY_0"),
                Some("url.xsi-push-is-off:.pushInsteadOf")
            );
        }
    }

    #[test]
    fn a_rule_of_the_persons_that_git_prefers_stops_the_start() {
        let remotes = [
            remote("origin", &["https://example.com/a.git"], &[]),
            remote(
                "up",
                &["https://example.com/b.git"],
                &["https://example.com/pb.git"],
            ),
        ];
        let own = |kind: &str, value: &str| vec![(kind.to_string(), value.to_string())];
        // Any push rule of theirs beats the empty catch-all for an address typed
        // by hand, however short it is.
        for value in ["https://example.com/", "https://example.com/a.git"] {
            let reason = own_rule_that_wins(&remotes, &own("pushinsteadof", value)).unwrap();
            assert!(reason.contains(value), "{reason}");
        }
        // A shorter insteadOf loses to XSI's whole push address.
        assert!(own_rule_that_wins(&remotes, &own("insteadof", "https://example.com/")).is_none());
        // One as long as XSI's wins the tie.
        let reason =
            own_rule_that_wins(&remotes, &own("insteadof", "https://example.com/pb.git")).unwrap();
        assert!(reason.contains("up"), "{reason}");
        // An insteadOf on an address only fetched from is no push rule.
        assert!(
            own_rule_that_wins(&remotes, &own("insteadof", "https://example.com/a.git")).is_none()
        );
    }

    #[test]
    fn reads_the_persons_own_rules_but_not_xsis() {
        let dir = temp_dir("own");
        git(&dir, &["init", "-q"]);
        git(
            &dir,
            &[
                "config",
                "url.https://mirror.example/.pushInsteadOf",
                "https://example.com/",
            ],
        );
        git(
            &dir,
            &[
                "config",
                "url.xsi-push-is-off:.insteadOf",
                "https://example.com/x.git",
            ],
        );
        assert_eq!(
            own_rewrites(&dir),
            [(
                "pushinsteadof".to_string(),
                "https://example.com/".to_string()
            )]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi-safe-env-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git(dir: &Path, args: &[&str]) -> std::process::Output {
        Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap()
    }

    #[test]
    fn finds_every_separate_push_address() {
        let dir = temp_dir("urls");
        git(&dir, &["init", "-q"]);
        git(
            &dir,
            &["remote", "add", "origin", "https://example.com/a.git"],
        );
        git(&dir, &["remote", "add", "up", "https://example.com/b.git"]);
        git(
            &dir,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                "https://example.com/pa.git",
            ],
        );
        git(
            &dir,
            &[
                "config",
                "--add",
                "remote.up.pushurl",
                "https://example.com/pb1.git",
            ],
        );
        git(
            &dir,
            &[
                "config",
                "--add",
                "remote.up.pushurl",
                "https://example.com/pb2.git",
            ],
        );
        let mut urls = push_urls(&dir);
        urls.sort();
        assert_eq!(
            urls,
            [
                "https://example.com/pa.git",
                "https://example.com/pb1.git",
                "https://example.com/pb2.git"
            ]
        );
        assert!(push_urls(&dir.join("not-a-repo")).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
