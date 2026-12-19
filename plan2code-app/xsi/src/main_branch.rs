//! Which main a run starts from: the newer of the server's and this
//! computer's. Only the main branch is downloaded, into a ref of XSI's own
//! (`refs/xsi/<project>/server-main`); the person's branches, their remote
//! refs and `FETCH_HEAD` are never written. Every call goes through
//! `git.rs`, so it can never stop to ask for a sign-in.

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::git::{self, GitError, Options};
use crate::project_copy::ref_part;
use crate::settings::ProjectSettings;

/// The longest the server may take to answer.
pub const SERVER_LIMIT: Duration = Duration::from_secs(60);

/// Where the main a run starts from came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum From {
    ThisComputer,
    Server,
}

/// The main a run starts from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Main {
    pub commit: String,
    pub from: From,
    /// Why this computer's main was used although a server was named: the
    /// run's note. `None` when nothing needs saying.
    pub note: Option<String>,
}

/// `refs/xsi/<project>/server-main`.
pub fn server_ref(project: &str) -> String {
    format!("refs/xsi/{}/server-main", ref_part(project))
}

/// The remote the main branch comes from and its name there: the branch's
/// own upstream, else `origin`, else the only remote. `None` with no remote.
pub fn upstream(folder: &Path, main: &str) -> Option<(String, String)> {
    let config = |key: &str| {
        git::text(folder, &["config", "--get", key])
            .ok()
            .filter(|v| !v.is_empty())
    };
    let remotes: Vec<String> = git::text(folder, &["remote"])
        .map(|t| t.lines().map(str::to_string).collect())
        .unwrap_or_default();
    let remote = config(&format!("branch.{main}.remote"))
        .filter(|r| remotes.contains(r))
        .or_else(|| remotes.iter().find(|r| *r == "origin").cloned())
        .or_else(|| (remotes.len() == 1).then(|| remotes[0].clone()))?;
    let merge = config(&format!("branch.{main}.merge"))
        .and_then(|m| m.strip_prefix("refs/heads/").map(str::to_string))
        .unwrap_or_else(|| main.to_string());
    Some((remote, merge))
}

fn commit_of(folder: &Path, name: &str) -> Option<String> {
    git::text(
        folder,
        &["rev-parse", "--verify", "-q", &format!("{name}^{{commit}}")],
    )
    .ok()
    .filter(|c| !c.is_empty())
}

fn is_ancestor(folder: &Path, older: &str, newer: &str) -> Result<bool, String> {
    git::yes(folder, &["merge-base", "--is-ancestor", older, newer]).map_err(|e| e.to_string())
}

/// Download the server's main into XSI's own ref, within `limit`. The
/// commit, or why not.
pub fn fetch_server_main(
    folder: &Path,
    project: &str,
    remote: &str,
    branch: &str,
    limit: Duration,
) -> Result<String, String> {
    let into = server_ref(project);
    let refspec = format!("+refs/heads/{branch}:{into}");
    let args = [
        "-c",
        "fetch.recurseSubmodules=false",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--no-auto-gc",
        // An empty map: no remote ref of the person's is updated alongside.
        "--refmap=",
        remote,
        &refspec,
    ];
    match git::git_with(folder, &args, &Options::limit(limit)) {
        Ok(_) => {
            commit_of(folder, &into).ok_or_else(|| format!("the server has no branch {branch}"))
        }
        Err(GitError::TimedOut(_)) => Err(format!(
            "the server did not answer within {} seconds",
            limit.as_secs()
        )),
        Err(error) => Err(error.to_string()),
    }
}

/// The main a run of `project` (its folder name `name`) starts from.
pub fn newest_main(project: &ProjectSettings, name: &str) -> Result<Main, String> {
    newest_main_within(project, name, SERVER_LIMIT)
}

/// `newest_main` with the server's time limit given.
pub fn newest_main_within(
    project: &ProjectSettings,
    name: &str,
    limit: Duration,
) -> Result<Main, String> {
    let folder = &project.folder;
    let main = &project.main_branch;
    let local = commit_of(folder, &format!("refs/heads/{main}"));
    let Some((remote, branch)) = upstream(folder, main) else {
        return local
            .map(|commit| Main {
                commit,
                from: From::ThisComputer,
                note: None,
            })
            .ok_or_else(|| format!("This computer has no branch {main}."));
    };
    let this = |commit: String, note: String| Main {
        commit,
        from: From::ThisComputer,
        note: Some(note),
    };
    let server = match fetch_server_main(folder, name, &remote, &branch, limit) {
        Ok(server) => server,
        Err(why) => {
            let local = local.ok_or_else(|| {
                format!(
                    "This computer has no branch {main}, and the server could not be used: {why}."
                )
            })?;
            return Ok(this(
                local,
                format!("Started from this computer's {main}: {why}."),
            ));
        }
    };
    let Some(local) = local else {
        return Ok(Main {
            commit: server,
            from: From::Server,
            note: None,
        });
    };
    if local == server || is_ancestor(folder, &server, &local)? {
        return Ok(Main {
            commit: local,
            from: From::ThisComputer,
            note: None,
        });
    }
    if is_ancestor(folder, &local, &server)? {
        return Ok(Main {
            commit: server,
            from: From::Server,
            note: None,
        });
    }
    Ok(this(
        local,
        format!(
            "Started from this computer's {main}: it and the server's {main} each have commits the other lacks."
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_server_ref_is_xsis_own() {
        assert_eq!(server_ref("a b.c"), "refs/xsi/a-b-c/server-main");
    }
}
