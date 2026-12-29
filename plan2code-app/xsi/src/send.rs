//! Sending an approved branch on: push that one branch, never forced, and
//! open a pull request with the git server's own tool. Nothing here is called
//! without a press, and XSI never pushes `XSI` or main.

use std::ffi::OsString;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::approve::BRANCH_PREFIX;
use crate::git::{self, GitError, Options};
use crate::main_branch::upstream;
use crate::project_copy::CopyOf;
use crate::rebuild::load_runs;
use crate::run::record::RunRecord;

/// The longest a push may take.
pub const PUSH_LIMIT: Duration = Duration::from_secs(5 * 60);
const TOOL_LIMIT: Duration = Duration::from_secs(60);

/// The git servers' own tools.
#[derive(Clone, Debug)]
pub struct Tools {
    pub gh: OsString,
    pub glab: OsString,
}

impl Default for Tools {
    fn default() -> Self {
        Tools {
            gh: "gh".into(),
            glab: "glab".into(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Server {
    GitHub,
    GitLab,
}

fn approved_branch(folder: &Path, branch: &str) -> Result<String, String> {
    let name = format!("refs/heads/{branch}");
    if !branch.starts_with(BRANCH_PREFIX)
        || !git::yes(folder, &["rev-parse", "--verify", "-q", &name]).unwrap_or(false)
    {
        return Err(format!("{branch} is not a branch Approve made."));
    }
    Ok(name)
}

fn answer(stdout: &[u8], stderr: &[u8]) -> String {
    [stdout, stderr]
        .iter()
        .map(|part| String::from_utf8_lossy(part).trim().to_string())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Push `branch` to the remote of main, with the person's own sign-in. Both
/// answers are git's own words.
pub fn push(folder: &Path, main_branch: &str, branch: &str) -> Result<String, String> {
    let name = approved_branch(folder, branch)?;
    let (remote, _) = upstream(folder, main_branch)
        .ok_or_else(|| "This project has no server to push to.".to_string())?;
    let refspec = format!("{name}:{name}");
    match git::git_with(
        folder,
        &["push", "--no-follow-tags", "--", &remote, &refspec],
        &Options::limit(PUSH_LIMIT),
    ) {
        Ok(out) => Ok(answer(&out.stdout, &out.stderr)),
        Err(GitError::Failed { stdout, stderr, .. }) => Err(answer(&stdout, &stderr)),
        Err(other) => Err(other.to_string()),
    }
}

/// The host a remote's address names; `None` for a folder on this computer.
pub fn host_of(url: &str) -> Option<String> {
    let rest = match url.split_once("://") {
        Some(("file", _)) => return None,
        Some((_, rest)) => rest,
        // `git@host:path`; a drive letter is not a host.
        None => {
            let (host, _) = url.split_once(':')?;
            if host.len() < 2 || host.contains(['/', '\\']) {
                return None;
            }
            url
        }
    };
    let authority = rest.split('/').next()?;
    let host = authority.rsplit('@').next()?.split(':').next()?;
    (!host.is_empty()).then(|| host.to_lowercase())
}

struct Target {
    tool: OsString,
    server: Server,
    url: String,
    base: String,
}

/// Run a server's tool in `folder`: whether it ended well, and what it said.
fn run_tool(tool: &OsString, folder: &Path, args: &[&str]) -> (bool, String) {
    let mut command = Command::new(tool);
    command
        .args(args)
        .current_dir(folder)
        .env("PATH", plan2code_app_lib::node_check::resolved_path())
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_PROMPT", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => return (false, e.to_string()),
    };
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            bytes
        })
    };
    let stdout = read(child.stdout.take().map(|p| Box::new(p) as _));
    let stderr = read(child.stderr.take().map(|p| Box::new(p) as _));
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = stdout.join().unwrap_or_default();
                let err = stderr.join().unwrap_or_default();
                return (status.success(), answer(&out, &err));
            }
            Ok(None) if started.elapsed() < TOOL_LIMIT => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return (false, "It did not finish in time.".into());
            }
        }
    }
}

/// The tool that can open a pull request here: installed, and signed in to the
/// server main comes from.
fn target(folder: &Path, main_branch: &str, tools: &Tools) -> Option<Target> {
    let (remote, base) = upstream(folder, main_branch)?;
    let url = git::text(folder, &["remote", "get-url", &remote]).ok()?;
    let host = host_of(&url)?;
    let candidates = if host.contains("github") {
        vec![(Server::GitHub, &tools.gh)]
    } else if host.contains("gitlab") {
        vec![(Server::GitLab, &tools.glab)]
    } else {
        // A server under its own name: whichever tool is signed in to it.
        vec![(Server::GitHub, &tools.gh), (Server::GitLab, &tools.glab)]
    };
    candidates
        .into_iter()
        .find(|(_, tool)| run_tool(tool, folder, &["auth", "status", "--hostname", &host]).0)
        .map(|(server, tool)| Target {
            tool: tool.clone(),
            server,
            url: url.clone(),
            base: base.clone(),
        })
}

/// Whether the pull request button shows.
pub fn can_open_pull_request(folder: &Path, main_branch: &str, tools: &Tools) -> bool {
    target(folder, main_branch, tools).is_some()
}

/// The title and text of a pull request: the summaries of the runs on
/// `branch`.
pub fn pull_request_text(
    home: &Path,
    copy: &CopyOf,
    branch: &str,
) -> Result<(String, String), String> {
    let mut summaries = Vec::new();
    let mut first = None;
    for (number, run) in load_runs(home, &copy.name)? {
        if !run.stack.approved_branches.iter().any(|b| b == branch) {
            continue;
        }
        let record = RunRecord::load(home, &copy.name, number)?.unwrap_or_default();
        let summary = record
            .summary
            .map(|s| s.summary.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| record.idea.clone())
            .unwrap_or_default();
        first.get_or_insert_with(|| record.idea.unwrap_or_else(|| branch.to_string()));
        summaries.push(format!("- Run {number}: {summary}"));
    }
    let first = first.ok_or_else(|| format!("No approved run is on {branch}."))?;
    let whole = first.split_whitespace().collect::<Vec<_>>().join(" ");
    let short = shortened(&whole, TITLE_LENGTH);
    let mut body = summaries.join("\n");
    if short != whole {
        body = format!("{}\n\n{body}", first.trim());
    }
    let title = match summaries.len() {
        1 => short,
        n => format!("{short} (and {} more)", n - 1),
    };
    Ok((title, body))
}

/// The most of an idea that goes in a title: GitHub refuses one over 256
/// characters and GitLab one over 255.
const TITLE_LENGTH: usize = 200;

/// `text` cut at a word to at most `most` characters.
fn shortened(text: &str, most: usize) -> String {
    if text.chars().count() <= most {
        return text.to_string();
    }
    let cut: String = text.chars().take(most - 3).collect();
    let cut = cut.rsplit_once(' ').map_or(cut.as_str(), |(head, _)| head);
    format!("{}...", cut.trim_end_matches([',', ';', ':', '.', ' ']))
}

/// Open a pull request (a merge request on GitLab) for a pushed `branch`. The
/// answer is the tool's own words, the new request's address among them.
pub fn open_pull_request(
    home: &Path,
    copy: &CopyOf,
    branch: &str,
    tools: &Tools,
) -> Result<String, String> {
    approved_branch(&copy.folder, branch)?;
    let target = target(&copy.folder, &copy.main_branch, tools)
        .ok_or_else(|| "No tool for this git server is installed and signed in.".to_string())?;
    let (title, body) = pull_request_text(home, copy, branch)?;
    let (base, url) = (target.base.as_str(), target.url.as_str());
    let args: Vec<&str> = match target.server {
        Server::GitHub => vec![
            "pr", "create", "--repo", url, "--head", branch, "--base", base, "--title", &title,
            "--body", &body,
        ],
        Server::GitLab => vec![
            "mr",
            "create",
            "--repo",
            url,
            "--source-branch",
            branch,
            "--target-branch",
            base,
            "--title",
            &title,
            "--description",
            &body,
            "--yes",
        ],
    };
    match run_tool(&target.tool, &copy.folder, &args) {
        (true, said) => Ok(said),
        (false, said) => Err(said),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_host_is_read_from_each_address_form() {
        for url in [
            "https://github.com/a/b.git",
            "ssh://git@github.com:22/a/b",
            "git@GitHub.com:a/b.git",
        ] {
            assert_eq!(host_of(url).as_deref(), Some("github.com"), "{url}");
        }
        for url in ["C:/repos/b.git", "/srv/b.git", "../b", "file:///srv/b.git"] {
            assert_eq!(host_of(url), None, "{url}");
        }
    }
}
