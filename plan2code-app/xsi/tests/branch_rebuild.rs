//! Rebuilding the XSI branch, on throwaway git folders, with the pretend agent
//! for repairs (Phase 6).

#[path = "common/git_fixture.rs"]
mod git_fixture;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::thread;
use std::time::{Duration, Instant};

use git_fixture::{commit_all, folder, git, server, try_git, write, Repo};
use plan2code_app_lib::agents::{Agent, CustomAgent};
use plan2code_app_lib::models::StrengthRow;
use plan2code_xsi_lib::agent_entry::Unattended;
use plan2code_xsi_lib::agent_runner::{
    self, done_command, failed_command, AgentJob, Outcome, RunContext, RunningJob, Timing,
};
use plan2code_xsi_lib::checks::{checks_on_main, new_failures, run_checks, CheckResult};
use plan2code_xsi_lib::door::{install_tool, Door};
use plan2code_xsi_lib::main_branch::{self, newest_main_within, From};
use plan2code_xsi_lib::project_copy::{make_copy, CopyOf};
use plan2code_xsi_lib::rebuild::{
    self, answer_in_main, apply, join_stack, load_runs, prepare, take_off, try_again, Applied,
    Builder, Place,
};
use plan2code_xsi_lib::repair::{RepairAgent, RunCommits};
use plan2code_xsi_lib::settings::ProjectSettings;

/* ------------------------------------------------------------ the project */

/// The checks: one line in `rules.txt` per check, `name|file|text` (the file
/// holds the text), `name|@fail` (always fails) or `name|@flaky|<path>` (fails
/// the first time only). TAP output; one name as the argument runs only it.
const CHECK_SCRIPT: &str = r#"import fs from 'node:fs';
const only = process.argv[2];
let n = 0, bad = 0;
for (const line of fs.readFileSync('rules.txt', 'utf8').split('\n').filter(Boolean)) {
  const [name, file, text] = line.split('|');
  if (only && name !== only) continue;
  n++;
  let ok;
  if (file === '@fail') ok = false;
  else if (file === '@flaky') { ok = fs.existsSync(text); if (!ok) fs.writeFileSync(text, '1'); }
  else ok = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);
  console.log(`${ok ? 'ok' : 'not ok'} ${n} - ${name}`);
  if (!ok) bad++;
}
process.exit(bad ? 1 : 0);
"#;

struct Project {
    repo: Repo,
    home: PathBuf,
    copy: CopyOf,
    settings: ProjectSettings,
}

impl Project {
    fn new(tag: &str) -> Project {
        let repo = Repo::new(tag);
        repo.write("check.mjs", CHECK_SCRIPT);
        repo.write("rules.txt", "");
        repo.write("a.txt", "one\ntwo\nthree\nfour\nfive\nsix\nseven\n");
        repo.write("b.txt", "bee\n");
        repo.write(".gitignore", "node_modules/\n");
        repo.commit("The project");
        let home = folder(&format!("{tag} home"));
        let copy = CopyOf {
            name: "proj".into(),
            folder: repo.dir.clone(),
            main_branch: "main".into(),
            copies: folder(&format!("{tag} copies")),
        };
        make_copy(&copy).unwrap();
        let settings = ProjectSettings {
            folder: repo.dir.clone(),
            check_command: "node check.mjs".into(),
            single_check_command: "node check.mjs \"{test}\"".into(),
            ..ProjectSettings::default()
        };
        Project {
            repo,
            home,
            copy,
            settings,
        }
    }

    fn main(&self) -> String {
        self.repo.git(&["rev-parse", "main"])
    }

    fn xsi(&self) -> String {
        self.repo.git(&["rev-parse", "XSI"])
    }

    /// A finished run, built in the copy on top of `XSI`: its files, one
    /// commit per phase.
    fn run(&self, number: u32, phases: &[&[(&str, &str)]]) -> RunCommits {
        let path = self.copy.path();
        let base = git(&path, &["rev-parse", "HEAD"]);
        for (i, files) in phases.iter().enumerate() {
            for (file, text) in *files {
                write(&path, file, text);
            }
            commit_all(&path, &format!("Run {number}, phase {}", i + 1));
        }
        let head = git(&path, &["rev-parse", "HEAD"]);
        let commits = RunCommits {
            base,
            head,
            message: format!("Run {number}"),
        };
        join_stack(&self.home, &self.copy.name, number, &commits).unwrap();
        commits
    }

    /// A commit on the person's main.
    fn on_main(&self, files: &[(&str, &str)], message: &str) -> String {
        for (file, text) in files {
            self.repo.write(file, text);
        }
        self.repo.commit(message)
    }

    fn builder<'a>(&'a self, agent: Option<&'a dyn RepairAgent>) -> Builder<'a> {
        Builder {
            home: &self.home,
            copy: &self.copy,
            project: &self.settings,
            main: self.main(),
            on_main: None,
            agent,
            repair_limit: Duration::from_secs(60),
        }
    }

    fn file_on_xsi(&self, file: &str) -> String {
        self.repo.git(&["show", &format!("XSI:{file}")])
    }

    fn place(&self, number: u32) -> Place {
        load_runs(&self.home, &self.copy.name).unwrap()[&number]
            .stack
            .place
    }

    /// The person's main, branches, remote refs and working folder.
    fn persons_state(&self) -> (String, String, String) {
        (
            self.repo.git(&["rev-parse", "main"]),
            self.repo.git(&[
                "for-each-ref",
                "--format=%(refname) %(objectname)",
                "refs/heads/main",
                "refs/remotes",
                "refs/tags",
            ]),
            self.repo.git(&["status", "--porcelain", "--branch"]),
        )
    }
}

fn a_with(line: usize, text: &str) -> String {
    let mut lines: Vec<String> = "one\ntwo\nthree\nfour\nfive\nsix\nseven"
        .split('\n')
        .map(str::to_string)
        .collect();
    lines[line] = text.to_string();
    lines.join("\n") + "\n"
}

/* ------------------------------------------------------ the pretend agent */

static AGENT_LOCK: Mutex<()> = Mutex::new(());

fn fake_agent_path() -> PathBuf {
    static BUILD: Once = Once::new();
    BUILD.call_once(|| {
        let status = Command::new(env!("CARGO"))
            .args(["build", "-p", "fake-agent"])
            .status()
            .expect("run cargo");
        assert!(status.success(), "could not build the fake agent");
    });
    let exe = std::env::current_exe().unwrap();
    exe.parent()
        .and_then(|deps| deps.parent())
        .unwrap()
        .join(format!("fake-agent{}", std::env::consts::EXE_SUFFIX))
}

fn fake_agent() -> Agent {
    Agent::Custom(CustomAgent {
        id: "fake".into(),
        name: "Fake agent".into(),
        command: fake_agent_path().to_string_lossy().into_owned(),
        args: vec!["{model}".into(), "{prompt}".into()],
        prompt: String::new(),
        bypass_args: vec![],
        model_args: vec!["--model".into(), "{model}".into()],
        models: vec![],
    })
}

/// What the pretend agent does once it is ready, in the repair's folder.
type Script = Box<dyn Fn(&RunningJob, &Path) + Send + Sync>;

/// The fake agent through XSI's own agent runner, driven by a script.
struct Pretend {
    ctx: RunContext,
    run_dir: PathBuf,
    script: Script,
    /// Every prompt it was given.
    prompts: Mutex<Vec<String>>,
}

impl Pretend {
    fn new(tag: &str, script: Script) -> Pretend {
        let home = folder(&format!("{tag} agent home"));
        let door = Door::start().unwrap();
        let keys = door.open_run("repair");
        Pretend {
            ctx: RunContext {
                door,
                run: "repair".into(),
                keys,
                tool: install_tool(&home).unwrap(),
            },
            run_dir: home.join("run"),
            script,
            prompts: Mutex::new(Vec::new()),
        }
    }

    fn times(&self) -> usize {
        self.prompts.lock().unwrap().len()
    }
}

fn wait_text(job: &RunningJob, text: &str) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !job.screen().spaced_tail().contains(text) {
        assert!(Instant::now() < deadline, "never saw {text:?}");
        thread::sleep(Duration::from_millis(50));
    }
}

fn say(job: &RunningJob, line: &str) {
    job.input(format!("{line}\r").as_bytes());
}

/// Write `text` to `file` through the agent; `\n` in it is a line break.
fn agent_writes(job: &RunningJob, file: &str, text: &str) {
    say(job, &format!("FILE {file} {}", text.replace('\n', "\\n")));
    wait_text(job, &format!("FILE written {file}"));
}

impl RepairAgent for Pretend {
    fn signals(&self) -> (String, String) {
        (done_command(&self.ctx.tool), failed_command(&self.ctx.tool))
    }

    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome {
        let _one = AGENT_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        self.prompts.lock().unwrap().push(prompt.to_string());
        let job = AgentJob {
            agent: fake_agent(),
            strength: "thrifty".into(),
            effort: None,
            prompt: "repair".into(),
            folder: folder.to_path_buf(),
            read_only: false,
            extra_env: vec![],
            run_dir: self.run_dir.clone(),
            step: "repair".into(),
        };
        let mut rows = BTreeMap::new();
        rows.insert(
            "thrifty".to_string(),
            StrengthRow {
                model: "fake-model".into(),
                effort: None,
            },
        );
        let running =
            agent_runner::start_with(&job, &self.ctx, &Unattended::default(), &rows).unwrap();
        wait_text(&running, "FAKE-AGENT ready");
        let stop = running.stop_handle();
        let over = Arc::new(AtomicBool::new(false));
        let watch = Arc::clone(&over);
        let started = Instant::now();
        thread::spawn(move || {
            while !watch.load(Ordering::SeqCst) {
                if started.elapsed() >= limit {
                    stop.store(true, Ordering::SeqCst);
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
        });
        (self.script)(&running, folder);
        let outcome = agent_runner::wait_for(&running, &Timing::default());
        over.store(true, Ordering::SeqCst);
        outcome
    }
}

const GOOD_REPORT: &str = r#"{"files":[{"file":"a.txt","did":"kept both lines","dropped":"","why":"they fit"}],"unsure":[],"stillDoesItsJob":"yes","reason":"it still adds its line"}"#;

/// A repair that resolves `a.txt` to `text`, reports and says done.
fn repairs_to(text: &'static str, report: &'static str) -> Script {
    Box::new(move |job, _| {
        agent_writes(job, "a.txt", text);
        agent_writes(job, "specs/_xsi/repair.json", report);
        say(job, "SIGNAL done repaired");
    })
}

/* ------------------------------------------------------------------ tests */

#[test]
fn nothing_changed_gives_the_same_files_and_the_same_commits() {
    let p = Project::new("same");
    let r1 = p.run(1, &[&[("b.txt", "bee one\n")], &[("c.txt", "sea\n")]]);
    let r2 = p.run(2, &[&[("d.txt", "dee\n")]]);
    let before = p.xsi();
    let tree = p.repo.git(&["rev-parse", "XSI^{tree}"]);
    let person = p.persons_state();

    let rebuilt = rebuild::rebuild(&p.builder(None)).unwrap();
    assert_eq!(rebuilt.runs, [1, 2]);
    assert_eq!(
        rebuilt.branch_commit, before,
        "each run kept its own commits"
    );
    assert_eq!(p.repo.git(&["rev-parse", "XSI^{tree}"]), tree);
    assert_eq!(r2.head, before);
    let runs = load_runs(&p.home, "proj").unwrap();
    assert_eq!(runs[&1].stack.head, r1.head);
    assert_eq!(p.persons_state(), person);
}

#[test]
fn main_moving_in_a_file_a_run_also_changes_moves_the_run_as_one_commit() {
    let p = Project::new("moved");
    p.run(1, &[&[("a.txt", &a_with(0, "ONE"))], &[("c.txt", "sea\n")]]);
    let main = p.on_main(&[("a.txt", &a_with(6, "SEVEN"))], "Main moves on");
    let person = p.persons_state();

    let rebuilt = rebuild::rebuild(&p.builder(None)).unwrap();
    assert_eq!(rebuilt.runs, [1]);
    let xsi = p.xsi();
    assert_eq!(
        p.repo.git(&["rev-parse", "XSI^"]),
        main,
        "one commit on main"
    );
    assert_eq!(p.repo.git(&["log", "-1", "--format=%s", &xsi]), "Run 1");
    let a = p.file_on_xsi("a.txt");
    assert!(
        a.starts_with("ONE\n") && a.trim_end().ends_with("SEVEN"),
        "{a}"
    );
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(
        (run.stack.base.as_str(), run.stack.head.as_str()),
        (main.as_str(), xsi.as_str())
    );
    assert!(!run.stack.changed_since_built, "a clean move is no repair");
    // The copy is on the new branch with nothing left over.
    assert_eq!(git(&p.copy.path(), &["rev-parse", "HEAD"]), xsi);
    assert_eq!(git(&p.copy.path(), &["status", "--porcelain"]), "");
    assert_eq!(
        p.persons_state(),
        person,
        "the person's main and folder never change"
    );
}

#[test]
fn a_waiting_run_moved_by_a_rebuild_keeps_its_commits_reachable() {
    let p = Project::new("reachable");
    p.run(1, &[&[("a.txt", &a_with(0, "ONE"))]]);
    p.run(
        2,
        &[&[(
            "c.txt", "sea
",
        )]],
    );
    p.on_main(&[("a.txt", &a_with(6, "SEVEN"))], "Main moves on");

    rebuild::rebuild(&p.builder(None)).unwrap();
    // Only what a ref holds survives git's cleaning.
    p.repo.git(&[
        "reflog",
        "expire",
        "--expire=now",
        "--expire-unreachable=now",
        "--all",
    ]);
    p.repo.git(&["gc", "--quiet", "--prune=now"]);
    let runs = load_runs(&p.home, "proj").unwrap();
    for number in [1, 2] {
        let stack = &runs[&number].stack;
        assert_eq!(stack.place, Place::OnStack);
        for commit in [&stack.base, &stack.head] {
            let there = p
                .repo
                .git(&["cat-file", "-t", &format!("{commit}^{{commit}}")]);
            assert_eq!(there, "commit", "run {number}: {commit}");
        }
        assert!(!rebuild::commits_gone(&p.repo.dir, stack).unwrap());
    }
}

#[test]
fn a_rebuild_saves_only_work_that_really_was_unfinished() {
    let w = Project::new("unfinished");
    w.run(1, &[&[("b.txt", "bee one\n")]]);
    w.on_main(&[("other.txt", "new\n")], "Main moves");
    rebuild::rebuild(&w.builder(None)).unwrap();
    let saved = || {
        w.repo
            .git(&["for-each-ref", "--format=%(refname)", "refs/xsi/"])
            .lines()
            .filter(|name| name.contains("/unfinished/"))
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    assert_eq!(saved(), Vec::<String>::new(), "the copy was clean");
    write(&w.copy.path(), "half.txt", "half\n");
    w.on_main(&[("other.txt", "newer\n")], "Main moves again");
    rebuild::rebuild(&w.builder(None)).unwrap();
    let kept = saved();
    assert_eq!(kept.len(), 1, "{kept:?}");
    let files = w
        .repo
        .git(&["diff", "--name-only", &format!("{0}^..{0}", kept[0])]);
    assert_eq!(files, "half.txt");
}

#[test]
fn a_run_taken_out_of_the_middle_leaves_the_others_and_keeps_its_commits() {
    let p = Project::new("middle");
    p.run(1, &[&[("c.txt", "sea\n")]]);
    let r2 = p.run(2, &[&[("d.txt", "dee\n")]]);
    p.run(3, &[&[("e.txt", "ee\n")]]);
    take_off(&p.home, &p.copy, 2, Place::Rejected, "Wrong idea").unwrap();

    let rebuilt = rebuild::rebuild(&p.builder(None)).unwrap();
    assert_eq!(rebuilt.runs, [1, 3]);
    let files = p.repo.git(&["ls-tree", "--name-only", "XSI"]);
    assert!(files.contains("c.txt") && files.contains("e.txt") && !files.contains("d.txt"));
    // Its commits are kept out of sight of the branch list.
    let kept = p.repo.git(&["rev-parse", "refs/xsi/proj/runs/2/rejected"]);
    assert_eq!(kept, r2.head);
    assert!(!p.repo.git(&["branch", "--list"]).contains("rejected"));
    // A rejected run never comes back by itself.
    let again = rebuild::rebuild(&p.builder(None)).unwrap();
    assert_eq!(again.runs, [1, 3]);
    assert_eq!(p.place(2), Place::Rejected);
}

#[test]
fn a_squash_merged_run_with_a_changelog_entry_leaves_the_stack() {
    let p = Project::new("squash");
    let r1 = p.run(1, &[&[("c.txt", "sea\n")], &[("a.txt", &a_with(1, "TWO"))]]);
    p.run(2, &[&[("d.txt", "dee\n")]]);
    // The person squash-merges run 1 and adds a changelog entry on main.
    p.repo.git(&["merge", "--squash", "-q", &r1.head]);
    p.repo.write("CHANGELOG.md", "## 1.1.0\n\n- Run 1.\n");
    p.repo.commit("Run 1, squash-merged");

    let rebuilt = rebuild::rebuild(&p.builder(None)).unwrap();
    assert_eq!(rebuilt.dropped_in_main, [1]);
    assert_eq!(rebuilt.runs, [2]);
    assert_eq!(p.place(1), Place::InMain);
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert!(run.stack.notes.iter().any(|n| n.contains("Found in main")));
    assert_eq!(
        p.repo.git(&["rev-parse", "refs/xsi/proj/runs/1/in-main"]),
        r1.head
    );
    assert_eq!(p.repo.git(&["rev-parse", "XSI^"]), p.main());
}

#[test]
fn an_approved_run_edited_before_it_was_merged_is_asked_about_and_sends_no_agent() {
    let p = Project::new("edited");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.run(2, &[&[("d.txt", "dee\n")]]);
    let mut runs = load_runs(&p.home, "proj").unwrap();
    let mut one = runs.remove(&1).unwrap();
    one.stack.approved = true;
    rebuild::save_run(&p.home, "proj", 1, &one).unwrap();
    // Merged after an edit to the same line.
    p.on_main(&[("a.txt", &a_with(1, "TWO, edited"))], "Run 1, edited");
    let agent = Pretend::new("edited", repairs_to("x\n", GOOD_REPORT));

    let rebuilt = rebuild::rebuild(&p.builder(Some(&agent))).unwrap();
    assert_eq!(rebuilt.asks, [1]);
    assert_eq!(rebuilt.runs, [2], "left out until the person answers");
    assert_eq!(agent.times(), 0, "no agent before the answer");
    // Off the branch while it waits, its commits are kept.
    let head = load_runs(&p.home, "proj").unwrap()[&1].stack.head.clone();
    assert_eq!(
        p.repo.git(&["rev-parse", "refs/xsi/proj/runs/1/asked"]),
        head
    );
    // Asked again at the next rebuild, still without an agent.
    assert_eq!(
        rebuild::rebuild(&p.builder(Some(&agent))).unwrap().asks,
        [1]
    );
    assert_eq!(agent.times(), 0);
    // Yes: it is in main and leaves the stack.
    answer_in_main(&p.home, &p.copy, 1, true).unwrap();
    let rebuilt = rebuild::rebuild(&p.builder(Some(&agent))).unwrap();
    assert!(rebuilt.asks.is_empty());
    assert_eq!(p.place(1), Place::InMain);
}

#[test]
fn an_approved_run_said_not_in_main_gets_its_repair() {
    let p = Project::new("not in main");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    let mut one = load_runs(&p.home, "proj").unwrap().remove(&1).unwrap();
    one.stack.approved = true;
    rebuild::save_run(&p.home, "proj", 1, &one).unwrap();
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let agent = Pretend::new(
        "not in main",
        repairs_to(
            "one\ntwo from main\nTWO\nthree\nfour\nfive\nsix\nseven\n",
            GOOD_REPORT,
        ),
    );
    assert_eq!(
        rebuild::rebuild(&p.builder(Some(&agent))).unwrap().asks,
        [1]
    );
    answer_in_main(&p.home, &p.copy, 1, false).unwrap();
    let rebuilt = rebuild::rebuild(&p.builder(Some(&agent))).unwrap();
    assert_eq!(agent.times(), 1);
    assert_eq!(rebuilt.repaired, [1]);
    assert!(p.file_on_xsi("a.txt").contains("TWO"));
}

#[test]
fn diverged_mains_use_this_computers_and_say_so() {
    let p = Project::new("diverged");
    let srv = server("diverged");
    p.repo
        .git(&["remote", "add", "origin", srv.to_str().unwrap()]);
    p.repo.git(&["push", "-q", "origin", "main"]);
    let remote_before = p.repo.git(&["rev-parse", "refs/remotes/origin/main"]);
    // Someone else pushes to the server's main.
    let other = folder("diverged other");
    git(&other, &["clone", "-q", srv.to_str().unwrap(), "."]);
    write(&other, "server.txt", "from the server\n");
    let server_commit = commit_all(&other, "On the server");
    git(&other, &["push", "-q", "origin", "main"]);

    // Only the server moved: its main is used.
    let person = p.persons_state();
    let main = newest_main_within(&p.settings, "proj", Duration::from_secs(60)).unwrap();
    assert_eq!(
        p.persons_state(),
        person,
        "the fetch leaves the person alone"
    );
    assert_eq!(
        (main.commit.as_str(), main.from, main.note),
        (server_commit.as_str(), From::Server, None)
    );
    assert_eq!(
        p.repo.git(&["rev-parse", "refs/xsi/proj/server-main"]),
        server_commit
    );
    // The person's main and remote refs are untouched, and no FETCH_HEAD.
    assert_eq!(
        p.repo.git(&["rev-parse", "refs/remotes/origin/main"]),
        remote_before
    );
    assert!(!p.repo.dir.join(".git/FETCH_HEAD").exists());

    // Now this computer has its own commit too.
    let local = p.on_main(&[("local.txt", "here\n")], "On this computer");
    let person = p.persons_state();
    let main = newest_main_within(&p.settings, "proj", Duration::from_secs(60)).unwrap();
    assert_eq!(p.persons_state(), person);
    assert_eq!(main.commit, local);
    assert_eq!(main.from, From::ThisComputer);
    assert!(main
        .note
        .unwrap()
        .contains("each have commits the other lacks"));
    assert_eq!(p.repo.git(&["rev-parse", "main"]), local);

    // No remote at all is normal and says nothing.
    p.repo.git(&["remote", "remove", "origin"]);
    let main = newest_main_within(&p.settings, "proj", Duration::from_secs(60)).unwrap();
    assert_eq!((main.from, main.note), (From::ThisComputer, None));
}

#[test]
fn a_server_that_asks_for_a_password_or_does_not_exist_fails_fast() {
    use std::io::{Read, Write};
    let p = Project::new("server");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(
                b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
        }
    });
    for url in [
        format!("http://127.0.0.1:{port}/x.git"),
        "http://127.0.0.1:9/x.git".to_string(),
    ] {
        let _ = try_git(&p.repo.dir, &["remote", "remove", "origin"]);
        p.repo.git(&["remote", "add", "origin", &url]);
        let started = Instant::now();
        let main = newest_main_within(&p.settings, "proj", Duration::from_secs(60)).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{url} took {:?}",
            started.elapsed()
        );
        assert_eq!(main.commit, p.main());
        assert_eq!(main.from, From::ThisComputer);
        assert!(main
            .note
            .unwrap()
            .starts_with("Started from this computer's main:"));
    }
    // The ref XSI fetches into is its own.
    assert_eq!(main_branch::server_ref("proj"), "refs/xsi/proj/server-main");
}

#[test]
fn a_repair_that_works_is_one_commit_marked_changed_with_what_was_dropped() {
    let p = Project::new("repair works");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let report = r#"{"files":[{"file":"a.txt","did":"kept both","dropped":"the old wording","why":"main reworded it"}],"unsure":["the order"],"stillDoesItsJob":"yes","reason":"it still adds TWO"}"#;
    let agent = Pretend::new(
        "repair works",
        repairs_to(
            "one\ntwo from main\nTWO\nthree\nfour\nfive\nsix\nseven\n",
            report,
        ),
    );
    let person = p.persons_state();
    let rebuilt = rebuild::rebuild(&p.builder(Some(&agent))).unwrap();
    assert_eq!(
        p.persons_state(),
        person,
        "the repair leaves the person alone"
    );
    assert_eq!(rebuilt.repaired, [1]);
    assert_eq!(rebuilt.runs, [1]);
    let prompt = agent.prompts.lock().unwrap()[0].clone();
    assert!(
        prompt.contains("- a.txt") && prompt.contains("The change to KEEP"),
        "{prompt}"
    );
    assert_eq!(p.repo.git(&["rev-parse", "XSI^"]), p.main(), "one commit");
    assert!(p.file_on_xsi("a.txt").contains("two from main\nTWO"));
    assert!(
        try_git(
            &p.repo.dir,
            &["cat-file", "-e", "XSI:specs/_xsi/repair.json"]
        )
        .status
        .code()
            != Some(0)
    );
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert!(run.stack.changed_since_built);
    assert_eq!(run.stack.dropped[0].dropped, "the old wording");
    assert_eq!(run.stack.unsure, ["the order"]);
    assert!(
        p.repo
            .git(&["rev-parse", "refs/xsi/proj/runs/1/replaced"])
            .len()
            == 40
    );
    // The repair's worktree is gone.
    assert!(!p.copy.copies.join(".repair").join("proj").exists());
}

#[test]
fn a_repair_commits_no_board_and_the_run_says_so() {
    let p = Project::new("repair board");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let repaired = "one\ntwo from main\nTWO\nthree\nfour\nfive\nsix\nseven\n";
    let agent = Pretend::new(
        "repair board",
        Box::new(move |job, _| {
            agent_writes(job, ".plan2code/boards/map.canvas", "new\n");
            agent_writes(job, "a.txt", repaired);
            agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
            say(job, "SIGNAL done repaired");
        }),
    );
    assert_eq!(
        rebuild::rebuild(&p.builder(Some(&agent))).unwrap().repaired,
        [1]
    );
    assert_eq!(
        p.repo
            .git(&["ls-tree", "-r", "--name-only", "XSI", ".plan2code"]),
        ""
    );
    let line =
        "XSI left out changes to 1 canvas board (map.canvas): boards are not changed in a run.";
    let notes = load_runs(&p.home, "proj").unwrap()[&1].stack.notes.clone();
    assert_eq!(notes.iter().filter(|n| *n == line).count(), 1, "{notes:?}");
}

#[test]
fn a_repair_that_leaves_a_marker_moves_head_or_runs_out_of_time_sets_the_run_aside() {
    // The guard looks before XSI commits what the agent left.
    let forbidden: Script = Box::new(|job, _| {
        agent_writes(job, "a.txt", "fixed\n");
        agent_writes(job, "secret/key.txt", "mine\n");
        agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
        say(job, "SIGNAL done repaired");
    });
    let cases: Vec<(&str, Script, &str)> = vec![
        ("off limits", forbidden, "off-limits"),
        (
            "marker",
            repairs_to("one\n<<<<<<< ours\ntwo\n", GOOD_REPORT),
            "conflict marker is left in a.txt",
        ),
        (
            "head",
            Box::new(|job, folder| {
                agent_writes(job, "a.txt", "fixed\n");
                agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
                git(
                    folder,
                    &["-c", "core.hooksPath=", "commit", "-qam", "agent commits"],
                );
                say(job, "SIGNAL done repaired");
            }),
            "moved HEAD",
        ),
        ("time", Box::new(|job, _| say(job, "QUIET 30")), "took over"),
        (
            "failed",
            Box::new(|job, _| say(job, "SIGNAL failed cannot be done honestly")),
            "cannot be done honestly",
        ),
    ];
    for (tag, script, why) in cases {
        let mut p = Project::new(&format!("aside {tag}"));
        p.settings.off_limits_files = vec!["secret/".into()];
        p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
        let r2 = p.run(2, &[&[("d.txt", "dee\n")]]);
        p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
        let agent = Pretend::new(&format!("aside {tag}"), script);
        let mut b = p.builder(Some(&agent));
        b.repair_limit = Duration::from_secs(4);
        let rebuilt = rebuild::rebuild(&b).unwrap();
        assert_eq!(rebuilt.aside.len(), 1, "{tag}");
        assert!(
            rebuilt.aside[0].1.contains(why),
            "{tag}: {}",
            rebuilt.aside[0].1
        );
        // The night goes on: run 2, built on run 1, is applied without it.
        assert_eq!(rebuilt.runs, [2], "{tag}");
        assert!(p
            .repo
            .git(&["ls-tree", "--name-only", "XSI"])
            .contains("d.txt"));
        assert_eq!(
            p.file_on_xsi("a.txt"),
            a_with(1, "two from main").trim_end()
        );
        assert_eq!(p.place(1), Place::Aside);
        assert!(
            p.repo
                .git(&["rev-parse", "refs/xsi/proj/runs/1/aside"])
                .len()
                == 40
        );
        assert_ne!(load_runs(&p.home, "proj").unwrap()[&2].stack.head, r2.head);
    }
}

#[test]
fn a_repair_that_says_little_is_left_sets_aside_and_try_again_keeps_it() {
    let p = Project::new("little");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let little = r#"{"files":[{"file":"a.txt","did":"kept main's line","dropped":"TWO","why":"main says it"}],"unsure":[],"stillDoesItsJob":"no","reason":"nothing of it is left"}"#;
    let agent = Pretend::new(
        "little",
        repairs_to(
            "one\ntwo from main\nthree\nfour\nfive\nsix\nseven\nnote\n",
            little,
        ),
    );
    let rebuilt = rebuild::rebuild(&p.builder(Some(&agent))).unwrap();
    assert!(
        rebuilt.aside[0].1.contains("Little is left"),
        "{:?}",
        rebuilt.aside
    );
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert!(run.stack.aside_little_left);
    // Not tried again by itself: it still clashes.
    assert!(rebuild::rebuild(&p.builder(Some(&agent)))
        .unwrap()
        .runs
        .is_empty());
    assert_eq!(agent.times(), 1);
    // Try again asks an agent, and this time it stays, dropped part first.
    let rebuilt = try_again(&p.builder(Some(&agent)), 1).unwrap();
    assert_eq!(agent.times(), 2);
    assert_eq!(rebuilt.runs, [1]);
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(run.stack.place, Place::OnStack);
    assert_eq!(run.stack.dropped[0].dropped, "TWO");
    assert!(run.stack.changed_since_built);
}

#[test]
fn a_set_aside_run_that_fits_again_goes_back_on_top() {
    let p = Project::new("fits");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.run(2, &[&[("d.txt", "dee\n")]]);
    take_off(&p.home, &p.copy, 1, Place::Aside, "It clashed").unwrap();
    // Main moves somewhere else: run 1 fits again with no agent.
    p.on_main(&[("b.txt", "bee from main\n")], "Main moves on");
    let mut b = p.builder(None);
    b.on_main = Some(checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap());
    let rebuilt = rebuild::rebuild(&b).unwrap();
    assert_eq!(rebuilt.came_back, [1]);
    assert_eq!(rebuilt.runs, [2, 1], "back on top");
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(run.stack.place, Place::OnStack);
    assert!(run.stack.changed_since_built);
    assert!(p.file_on_xsi("a.txt").contains("TWO"));

    // With no place free, it waits.
    let p = Project::new("no place");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.run(2, &[&[("d.txt", "dee\n")]]);
    take_off(&p.home, &p.copy, 1, Place::Aside, "It clashed").unwrap();
    let mut settings = p.settings.clone();
    settings.limits.waiting_runs = 1;
    let mut b = p.builder(None);
    b.project = &settings;
    assert!(rebuild::rebuild(&b).unwrap().came_back.is_empty());
    assert_eq!(p.place(1), Place::Aside);
}

#[test]
fn try_again_checks_a_run_that_applies_cleanly() {
    let p = Project::new("try again checks");
    p.on_main(&[("rules.txt", "has bee|b.txt|bee\n")], "Checks");
    let start = p.main();
    git(&p.copy.path(), &["reset", "-q", "--hard", &start]);
    p.repo.git(&["update-ref", "refs/heads/XSI", &start]);
    // It applies cleanly, but it breaks a check.
    p.run(1, &[&[("b.txt", "gone\n")]]);
    take_off(&p.home, &p.copy, 1, Place::Aside, "It broke a check").unwrap();
    let mut b = p.builder(None);
    b.on_main = Some(checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap());
    // Not back by itself: its checks fail.
    assert!(rebuild::rebuild(&b).unwrap().came_back.is_empty());
    assert_eq!(p.place(1), Place::Aside);
    // Try again applies it cleanly, runs the checks and sets it aside again.
    let rebuilt = try_again(&b, 1).unwrap();
    assert!(rebuilt.runs.is_empty(), "{rebuilt:?}");
    assert_eq!(rebuilt.aside.len(), 1, "{rebuilt:?}");
    let why = &rebuilt.aside[0].1;
    assert!(
        why.starts_with("With it on the branch") && why.contains("has bee"),
        "{why}"
    );
    assert_eq!(p.place(1), Place::Aside);
    assert_eq!(p.xsi(), p.main());
}

#[test]
fn checks_count_only_new_failures_that_fail_again() {
    let p = Project::new("checks");
    let flag = p.home.join("flaky ran once");
    p.on_main(
        &[(
            "rules.txt",
            &format!(
                "has bee|b.txt|bee\nbroken on main|@fail\nflaky|@flaky|{}\n",
                flag.to_string_lossy().replace('\\', "/")
            ),
        )],
        "Checks",
    );
    // On plain main: the broken check fails already, so it never counts.
    let on_main = checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap();
    assert!(on_main.built);
    assert!(
        on_main.failures.contains(&"broken on main".to_string()),
        "{:?}",
        on_main.failures
    );
    assert!(on_main.failures.contains(&"flaky".to_string()));
    let saved = std::fs::read_to_string(p.home.join("projects/proj/checks.json")).unwrap();
    assert!(saved.contains(&p.main()));
    // Used again while main has not moved: no second worktree, same result.
    std::fs::remove_file(&flag).ok();
    assert_eq!(
        checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap(),
        on_main
    );
    assert!(!flag.exists(), "it did not run again");

    // In the copy, with run changes: b.txt lost its bee, and flaky fails once.
    write(
        &p.copy.path(),
        "rules.txt",
        &std::fs::read_to_string(p.repo.dir.join("rules.txt")).unwrap(),
    );
    write(&p.copy.path(), "check.mjs", CHECK_SCRIPT);
    write(&p.copy.path(), "b.txt", "no longer\n");
    let out = p.home.join("out.txt");
    let result = run_checks(&p.copy.path(), &p.settings, &out);
    let main_without_flaky = CheckResult {
        failures: vec!["broken on main".into()],
        ..on_main.clone()
    };
    let found = new_failures(
        &p.copy.path(),
        &p.settings,
        &result,
        &main_without_flaky,
        &out,
    );
    assert_eq!(found.counted, ["has bee"]);
    assert_eq!(found.flaky, ["flaky"], "failed once, then passed");
    assert!(std::fs::read_to_string(&out).unwrap().contains("ok"));

    // Without a single-check command the whole round is repeated.
    std::fs::remove_file(&flag).ok();
    let mut whole = p.settings.clone();
    whole.single_check_command.clear();
    let result = run_checks(&p.copy.path(), &whole, &out);
    let found = new_failures(&p.copy.path(), &whole, &result, &main_without_flaky, &out);
    assert_eq!(
        (found.counted, found.flaky),
        (vec!["has bee".to_string()], vec!["flaky".to_string()])
    );

    // A single command that never runs the named check (it takes a file, or
    // its filter matches nothing) is not trusted: the whole round decides.
    write(
        &p.copy.path(),
        "no-such.mjs",
        "console.log('No tests found');\nprocess.exit(1);\n",
    );
    write(
        &p.copy.path(),
        "ran-none.mjs",
        "console.log('0 tests ran');\n",
    );
    // Script runners echo the command, the check's name with it: no proof.
    write(
        &p.copy.path(),
        "echoes.mjs",
        "console.log('> proj@1.0.0 test');\nconsole.log('> node check.mjs ' + process.argv[2]);\nconsole.log('$ node check.mjs ' + process.argv[2]);\nconsole.log('Ran all test suites with tests matching \"' + process.argv[2] + '\".');\n",
    );
    for script in ["no-such.mjs", "ran-none.mjs", "echoes.mjs"] {
        std::fs::remove_file(&flag).ok();
        let mut blind = p.settings.clone();
        blind.single_check_command = format!("node {script} \"{{test}}\"");
        let result = run_checks(&p.copy.path(), &blind, &out);
        let found = new_failures(&p.copy.path(), &blind, &result, &main_without_flaky, &out);
        assert_eq!(
            (found.counted, found.flaky),
            (vec!["has bee".to_string()], vec!["flaky".to_string()]),
            "{script}"
        );
    }
}

#[test]
fn a_repeat_that_did_not_run_through_proves_nothing_flaky() {
    let p = Project::new("repeat");
    let path = p.copy.path();
    let out = p.home.join("repeat.txt");
    let round = p.home.join("round");
    // Each round prints the next of `says`, the last one again after that.
    let judge = |says: &[&str]| {
        let _ = std::fs::remove_file(&round);
        write(
            &path,
            "rounds.cjs",
            &format!(
                "const fs = require('fs');\nconst f = {round:?};\nconst n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;\nfs.writeFileSync(f, String(n + 1));\nconst says = {says:?};\nconst say = says[Math.min(n, says.length - 1)];\nconsole.log(say);\nprocess.exit(say === 'ok' ? 0 : 1);\n"
            ),
        );
        let mut project = p.settings.clone();
        project.check_command = "node rounds.cjs".into();
        project.single_check_command.clear();
        let result = run_checks(&path, &project, &out);
        let on_main = CheckResult {
            built: true,
            failures: vec!["old".into()],
            ..CheckResult::default()
        };
        let found = new_failures(&path, &project, &result, &on_main, &out);
        (found.counted.join(","), found.flaky.join(","))
    };
    let broken = "error[E0425]: cannot find value\nerror: could not compile `proj`";
    let pair = |counted: &str, flaky: &str| (counted.to_string(), flaky.to_string());
    // The ordinary ones first.
    assert_eq!(judge(&["not ok 1 - late", "ok"]), pair("", "late"));
    assert_eq!(judge(&["not ok 1 - late"]), pair("late", ""));
    // The repeat did not build: it does not show that the check passes.
    assert_eq!(judge(&["not ok 1 - late", broken]), pair("late", ""));
    // The first round did not build, and the repeat finds a new failure.
    let first = plan2code_xsi_lib::checks::NOT_BUILT;
    assert_eq!(
        judge(&[broken, "not ok 1 - late\nnot ok 2 - old"]),
        pair("late", first)
    );
    assert_eq!(
        judge(&[broken, "not ok 1 - late", "ok"]),
        pair("", &format!("{first},late"))
    );
}

#[test]
fn the_short_lived_copies_leave_the_persons_other_worktrees_alone() {
    let p = Project::new("other worktrees");
    // The person's own worktree on a drive that is unplugged right now.
    let away = folder("other worktrees away");
    let away_tree = away.join("tree");
    p.repo.git(&[
        "worktree",
        "add",
        "-q",
        "--detach",
        away_tree.to_str().unwrap(),
    ]);
    std::fs::remove_dir_all(&away_tree).unwrap();
    checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap();
    let list = p.repo.git(&["worktree", "list", "--porcelain"]);
    // Only the person's worktree lives under "other worktrees away": every
    // record starts with "worktree", so a bare "tree" would always match.
    assert!(
        list.contains("other worktrees away"),
        "the person's worktree record stays:\n{list}"
    );
    assert!(!list.contains(".checks"), "XSI's own is gone:\n{list}");
    assert!(!p.copy.copies.join(".checks").join("proj").exists());
}

#[test]
fn two_repairs_that_each_bring_in_a_failure_are_both_set_aside() {
    let p = Project::new("two repairs");
    p.on_main(
        &[
            ("rules.txt", "has bee|b.txt|bee\nhas sea|c.txt|sea\n"),
            ("c.txt", "sea\n"),
        ],
        "Checks",
    );
    let start = p.main();
    git(&p.copy.path(), &["reset", "-q", "--hard", &start]);
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.run(
        2,
        &[&[("a.txt", &a_with(3, "FOUR").replace("two\n", "TWO\n"))]],
    );
    p.on_main(
        &[(
            "a.txt",
            &a_with(1, "two from main").replace("four\n", "four from main\n"),
        )],
        "Main moves on",
    );
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = Arc::clone(&calls);
    let agent = Pretend::new(
        "two repairs",
        Box::new(move |job, _| {
            if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                agent_writes(
                    job,
                    "a.txt",
                    "one\ntwo from main\nTWO\nthree\nfour from main\nfive\nsix\nseven\n",
                );
                agent_writes(job, "b.txt", "gone\n");
            } else {
                agent_writes(
                    job,
                    "a.txt",
                    "one\ntwo from main\nTWO\nthree\nFOUR\nfive\nsix\nseven\n",
                );
                agent_writes(job, "c.txt", "gone\n");
            }
            agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
            say(job, "SIGNAL done repaired");
        }),
    );
    let mut b = p.builder(Some(&agent));
    b.on_main = Some(checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap());
    let rebuilt = rebuild::rebuild(&b).unwrap();
    let aside: Vec<u32> = rebuilt.aside.iter().map(|(n, _)| *n).collect();
    assert_eq!(aside, [1, 2], "{rebuilt:?}");
    assert!(
        rebuilt.aside[0].1.contains("has bee"),
        "{:?}",
        rebuilt.aside
    );
    assert!(
        rebuilt.aside[1].1.contains("has sea"),
        "{:?}",
        rebuilt.aside
    );
    assert!(rebuilt.runs.is_empty() && rebuilt.repaired.is_empty());
    assert_eq!(p.xsi(), p.main());
    let on_xsi = run_checks(&p.copy.path(), &p.settings, &p.home.join("last.txt"));
    assert!(on_xsi.passed(), "{on_xsi:?}");
}

#[test]
fn main_that_does_not_build_cannot_start() {
    let p = Project::new("no build");
    let mut settings = p.settings.clone();
    settings.check_command =
        "node -e \"console.log('error: could not compile `x`'); process.exit(1)\"".into();
    let error = checks_on_main(&p.home, &p.copy, &settings, &p.main()).unwrap_err();
    assert!(error.contains("Main does not build"), "{error}");
    assert!(
        !p.copy.copies.join(".checks").join("proj").exists(),
        "the second copy is gone"
    );
}

#[test]
fn a_corrected_setup_is_seen_at_once_on_main_and_in_the_copy() {
    let mut p = Project::new("setup corrected");
    p.repo.write(".gitignore", "node_modules/\n.env\n");
    p.on_main(&[("rules.txt", "reads env|.env|KEY\n")], "Checks");
    git(&p.copy.path(), &["reset", "-q", "--hard", &p.main()]);
    p.repo.git(&["update-ref", "refs/heads/XSI", &p.main()]);
    p.run(1, &[&[("d.txt", "dee\n")]]);
    let look = |p: &Project| checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap();
    assert_eq!(look(&p).failures, ["reads env"]);
    // The person adds the private file: main and the command stay the same.
    p.repo.write(".env", "KEY=1\n");
    p.settings.private_files = vec![".env".into()];
    assert!(look(&p).passed(), "main was looked at again");
    // The copy has no such file yet; a run coming back is checked as main was.
    take_off(&p.home, &p.copy, 1, Place::Aside, "It clashed").unwrap();
    p.on_main(&[("c.txt", "sea\n")], "Main moves on");
    let mut b = p.builder(None);
    b.on_main = Some(look(&p));
    rebuild::rebuild(&b).unwrap();
    assert_eq!(p.place(1), Place::OnStack);
    // An old one in the copy is replaced.
    take_off(&p.home, &p.copy, 1, Place::Aside, "It clashed").unwrap();
    write(&p.copy.path(), ".env", "OLD\n");
    p.on_main(&[("c.txt", "sea again\n")], "Main moves again");
    let mut b = p.builder(None);
    b.on_main = Some(look(&p));
    rebuild::rebuild(&b).unwrap();
    assert_eq!(p.place(1), Place::OnStack);
}

#[test]
fn main_that_did_not_build_is_tried_again() {
    let p = Project::new("built later");
    let there = p.home.join("server is up");
    let mut settings = p.settings.clone();
    settings.check_command = format!(
        "node -e \"if (!require('fs').existsSync('{}')) {{ console.log('error: could not compile'); process.exit(1) }}\"",
        there.to_string_lossy().replace('\\', "/")
    );
    checks_on_main(&p.home, &p.copy, &settings, &p.main()).unwrap_err();
    std::fs::write(&there, "").unwrap();
    assert!(checks_on_main(&p.home, &p.copy, &settings, &p.main())
        .unwrap()
        .passed());
}

#[test]
fn a_repair_that_brings_in_a_new_failure_is_set_aside() {
    let p = Project::new("repair fails checks");
    p.on_main(&[("rules.txt", "has bee|b.txt|bee\n")], "Checks");
    let main_before_run = p.main();
    git(&p.copy.path(), &["reset", "-q", "--hard", &main_before_run]);
    p.repo
        .git(&["update-ref", "refs/heads/XSI", &main_before_run]);
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let agent = Pretend::new(
        "repair fails checks",
        Box::new(|job, _| {
            agent_writes(job, "a.txt", "one\ntwo from main\nTWO\n");
            agent_writes(job, "b.txt", "gone\n");
            agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
            say(job, "SIGNAL done repaired");
        }),
    );
    let mut b = p.builder(Some(&agent));
    b.on_main = Some(checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap());
    let rebuilt = rebuild::rebuild(&b).unwrap();
    assert!(rebuilt.runs.is_empty(), "{rebuilt:?}");
    assert!(
        rebuilt.aside[0].1.contains("has bee"),
        "{:?}",
        rebuilt.aside
    );
    assert_eq!(p.xsi(), p.main());
}

#[test]
fn a_thrown_away_repair_keeps_its_old_commits_and_answer_so_try_again_repairs_it() {
    let p = Project::new("thrown away");
    p.on_main(&[("rules.txt", "has bee|b.txt|bee\n")], "Checks");
    let main_before_run = p.main();
    git(&p.copy.path(), &["reset", "-q", "--hard", &main_before_run]);
    p.repo
        .git(&["update-ref", "refs/heads/XSI", &main_before_run]);
    let commits = p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    let mut one = load_runs(&p.home, "proj").unwrap().remove(&1).unwrap();
    one.stack.approved = true;
    rebuild::save_run(&p.home, "proj", 1, &one).unwrap();
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let agent = Pretend::new(
        "thrown away",
        Box::new(|job, _| {
            agent_writes(job, "a.txt", "one\ntwo from main\nTWO\n");
            agent_writes(job, "b.txt", "gone\n");
            agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
            say(job, "SIGNAL done repaired");
        }),
    );
    let mut b = p.builder(Some(&agent));
    b.on_main = Some(checks_on_main(&p.home, &p.copy, &p.settings, &p.main()).unwrap());
    assert_eq!(rebuild::rebuild(&b).unwrap().asks, [1]);
    answer_in_main(&p.home, &p.copy, 1, false).unwrap();

    // The repair breaks a check: set aside as it was before, answer kept.
    let rebuilt = rebuild::rebuild(&b).unwrap();
    assert_eq!(agent.times(), 1);
    assert!(rebuilt.aside[0].1.contains("has bee"), "{rebuilt:?}");
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(run.stack.place, Place::Aside);
    assert_eq!(
        (&run.stack.base, &run.stack.head),
        (&commits.base, &commits.head)
    );
    assert!(!run.stack.changed_since_built);
    assert_eq!(
        run.stack.in_main_question.as_ref().and_then(|q| q.answer),
        Some(false)
    );

    // Try again repairs it afresh instead of asking again.
    let rebuilt = try_again(&b, 1).unwrap();
    assert!(rebuilt.asks.is_empty(), "{rebuilt:?}");
    assert_eq!(agent.times(), 2);
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert!(
        !run.stack.keep_even_if_little,
        "Try again lasts one rebuild"
    );
}

/// An agent that is always at its usage limit.
struct AtItsLimit;

impl RepairAgent for AtItsLimit {
    fn signals(&self) -> (String, String) {
        ("done".into(), "failed".into())
    }
    fn run(&self, _: &Path, _: &str, _: Duration) -> Outcome {
        Outcome::AtLimit {
            message: "You've hit your limit".into(),
            until: None,
        }
    }
}

#[test]
fn a_repair_at_its_usage_limit_sets_no_run_aside() {
    let p = Project::new("repair limit");
    let commits = p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let before = p.xsi();
    let agent = plan2code_xsi_lib::repair::StopsAtLimit::new(&AtItsLimit);
    rebuild::rebuild(&p.builder(Some(&agent))).unwrap_err();
    assert_eq!(agent.limit().unwrap().0, "You've hit your limit");
    assert_eq!(p.place(1), Place::OnStack);
    assert_eq!(p.xsi(), before, "the branch stays");
    let run = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(run.stack.head, commits.head);

    // Try again at a limit: set aside as it was.
    let mut run = run.clone();
    run.stack.place = Place::Aside;
    run.stack.aside_reason = Some("It clashed.".into());
    rebuild::save_run(&p.home, "proj", 1, &run).unwrap();
    let agent = plan2code_xsi_lib::repair::StopsAtLimit::new(&AtItsLimit);
    try_again(&p.builder(Some(&agent)), 1).unwrap_err();
    let after = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(after.stack.place, Place::Aside);
    assert_eq!(after.stack.aside_reason.as_deref(), Some("It clashed."));

    // Also a run approved before it was set aside.
    let mut run = after.clone();
    run.stack.approved = true;
    run.stack.place = Place::OnStack;
    rebuild::save_run(&p.home, "proj", 1, &run).unwrap();
    let asked = rebuild::rebuild(&p.builder(Some(&AtItsLimit))).unwrap();
    assert_eq!(asked.asks, [1], "is it in main?");
    answer_in_main(&p.home, &p.copy, 1, false).unwrap();
    let mut run = load_runs(&p.home, "proj").unwrap()[&1].clone();
    run.stack.place = Place::Aside;
    run.stack.aside_reason = Some("It clashed.".into());
    rebuild::save_run(&p.home, "proj", 1, &run).unwrap();
    let agent = plan2code_xsi_lib::repair::StopsAtLimit::new(&AtItsLimit);
    try_again(&p.builder(Some(&agent)), 1).unwrap_err();
    let after = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(after.stack.place, Place::Aside);
    assert_eq!(after.stack.aside_reason.as_deref(), Some("It clashed."));
    assert!(after.stack.approved);
}

/// The person rejects the run in the window while its repair goes.
struct RejectedMeanwhile<'a>(&'a Project);

impl RepairAgent for RejectedMeanwhile<'_> {
    fn signals(&self) -> (String, String) {
        AtItsLimit.signals()
    }
    fn run(&self, folder: &Path, prompt: &str, limit: Duration) -> Outcome {
        use plan2code_xsi_lib::reject::{reject, RejectReason};
        let now = chrono::Utc::now();
        reject(&self.0.home, &self.0.copy, 1, RejectReason::WrongIdea, now).unwrap();
        AtItsLimit.run(folder, prompt, limit)
    }
}

#[test]
fn a_rejection_during_try_again_stands_when_the_repair_reaches_its_limit() {
    let p = Project::new("reject in repair");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let mut run = load_runs(&p.home, "proj").unwrap()[&1].clone();
    run.stack.place = Place::Aside;
    rebuild::save_run(&p.home, "proj", 1, &run).unwrap();
    let inner = RejectedMeanwhile(&p);
    let agent = plan2code_xsi_lib::repair::StopsAtLimit::new(&inner);
    try_again(&p.builder(Some(&agent)), 1).unwrap_err();
    let after = &load_runs(&p.home, "proj").unwrap()[&1];
    assert_eq!(after.stack.place, Place::Rejected);
    assert!(after.stack.rejected.is_some());
    assert!(!after.stack.kept.is_empty());
}

#[test]
fn a_kill_between_applying_and_moving_the_branch_leaves_the_old_branch_whole() {
    let p = Project::new("kill");
    p.run(1, &[&[("a.txt", &a_with(0, "ONE"))]]);
    p.run(2, &[&[("d.txt", "dee\n")]]);
    p.on_main(&[("a.txt", &a_with(6, "SEVEN"))], "Main moves on");
    let before = p.xsi();
    // Worked out and written to run.json, then killed before the move.
    let planned = prepare(&p.builder(None)).unwrap();
    let held = planned.rebuilt.branch_commit.clone();
    drop(planned);
    assert_eq!(p.xsi(), before, "the old branch is whole");
    // Every commit run.json now names is held by a ref, so none is lost.
    let planned_ref = rebuild::planned_ref("proj");
    assert_eq!(p.repo.git(&["rev-parse", &planned_ref]), held);
    for run in load_runs(&p.home, "proj").unwrap().values() {
        assert!(
            try_git(
                &p.repo.dir,
                &["merge-base", "--is-ancestor", &run.stack.head, &planned_ref]
            )
            .status
            .success(),
            "{} is held",
            run.stack.head
        );
    }
    assert!(p
        .repo
        .git(&["log", "--format=%s", "XSI"])
        .contains("Run 2, phase 1"));
    // The next rebuild gets it right from what was saved.
    let rebuilt = rebuild::rebuild(&p.builder(None)).unwrap();
    assert_eq!(rebuilt.runs, [1, 2]);
    assert_eq!(p.repo.git(&["rev-parse", "XSI~2"]), p.main());
    assert!(
        try_git(&p.repo.dir, &["rev-parse", "--verify", "-q", &planned_ref])
            .status
            .code()
            != Some(0),
        "the hold goes once the branch has moved"
    );
    let a = p.file_on_xsi("a.txt");
    assert!(a.starts_with("ONE\n") && a.contains("SEVEN"));
    assert!(p
        .repo
        .git(&["ls-tree", "--name-only", "XSI"])
        .contains("d.txt"));
    // A branch moved under the rebuild is never overwritten.
    let planned = prepare(&p.builder(None)).unwrap();
    let held = planned.rebuilt.branch_commit.clone();
    p.repo.git(&["update-ref", "refs/heads/XSI", &p.main()]);
    assert!(rebuild::settle(&p.builder(None), planned).is_err());
    assert_eq!(p.xsi(), p.main());
    assert_eq!(p.repo.git(&["rev-parse", &planned_ref]), held, "still held");
}

#[test]
fn apply_reads_a_clash_and_already_in_main() {
    let p = Project::new("apply");
    let r1 = p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    let main = p.on_main(&[("a.txt", &a_with(1, "other"))], "Clashing");
    match apply(&p.repo.dir, &main, &r1).unwrap() {
        Applied::Clash(files) => assert_eq!(files, ["a.txt"]),
        other => panic!("{other:?}"),
    }
    assert_eq!(
        apply(&p.repo.dir, &r1.base, &r1).unwrap(),
        Applied::Clean(r1.head.clone())
    );
    assert_eq!(
        apply(
            &p.repo.dir,
            &r1.head,
            &RunCommits {
                base: r1.base.clone(),
                ..r1.clone()
            }
        )
        .unwrap_or(Applied::Clash(vec![])),
        Applied::AlreadyInMain
    );
}

#[cfg(windows)]
#[test]
fn a_repair_that_links_a_folder_outside_is_refused_and_the_folder_stays() {
    let outside = folder("aside link outside");
    write(&outside, "file.txt", "real\n");
    let points = outside.clone();
    let p = Project::new("aside link");
    p.run(1, &[&[("a.txt", &a_with(1, "TWO"))]]);
    p.on_main(&[("a.txt", &a_with(1, "two from main"))], "Main moves on");
    let agent = Pretend::new(
        "aside link",
        Box::new(move |job, folder| {
            git_fixture::junction(&points, &folder.join("vendor"));
            git(folder, &["add", "-A"]);
            agent_writes(job, "a.txt", "fixed\n");
            agent_writes(job, "specs/_xsi/repair.json", GOOD_REPORT);
            say(job, "SIGNAL done repaired");
        }),
    );
    let rebuilt = rebuild::rebuild(&p.builder(Some(&agent))).unwrap();
    assert!(
        rebuilt.aside[0].1.contains("points outside the copy"),
        "{}",
        rebuilt.aside[0].1
    );
    assert_eq!(
        std::fs::read_to_string(outside.join("file.txt")).unwrap(),
        "real\n"
    );
}
