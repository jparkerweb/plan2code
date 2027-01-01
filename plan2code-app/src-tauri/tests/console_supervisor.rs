//! The supervisor against the real console: a temp project, no agent, no
//! Tauri. `PLAN2CODE_CONSOLE_DIR` points the lookup at the repo's own console
//! source and `PLAN2CODE_CONSOLE_HOME` keeps the sessions out of the user's
//! real console folder. Skipped entirely when node is not on PATH.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use plan2code_app_lib::console_supervisor::{
    app_origin, stop_console_session, ConsoleSupervisor, SESSION_ENDED, SETUP,
};

fn have_node() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn repo_console_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/web-console")
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("p2c-sup-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn setup() -> Option<PathBuf> {
    if !have_node() {
        eprintln!("skipping: node is not on PATH");
        return None;
    }
    let console = repo_console_dir();
    assert!(
        console.join("console.mjs").is_file(),
        "console source missing at {}",
        console.display()
    );
    std::env::set_var("PLAN2CODE_CONSOLE_DIR", &console);
    std::env::set_var("PLAN2CODE_CONSOLE_HOME", temp_dir("home"));
    // The console makes a boards folder for each project it opens.
    std::env::set_var("PLAN2CODE_BOARDS_DIR", temp_dir("boards"));
    std::env::set_var("PLAN2CODE_NO_BROWSER", "1");
    // Run inside the desktop app, the agent's in-app variables would have this
    // console announce itself to the live window and take it over.
    for name in [
        "PLAN2CODE_IN_APP",
        "PLAN2CODE_APP_ANNOUNCE",
        "PLAN2CODE_APP_TOKEN",
        "PLAN2CODE_CONSOLE_SID",
    ] {
        std::env::remove_var(name);
    }
    Some(temp_dir("project"))
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/F"])
        .output();
    #[cfg(not(windows))]
    let _ = Command::new("kill").args(["-9", &pid.to_string()]).output();
}

/// Runs `console.mjs <args>` in `project`, with `stdin` piped in; panics on a
/// non-zero exit, so a refused post or stop fails the test where it happened.
fn console(project: &Path, args: &[&str], stdin: &str) {
    let mut child = Command::new("node")
        .arg(repo_console_dir().join("console.mjs"))
        .args(args)
        .current_dir(project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run console.mjs");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(stdin.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "console.mjs {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// The detached server can take a beat to bind or die; ask until `want` holds.
fn until_health(sup: &ConsoleSupervisor, want: bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if sup.health() == want {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

#[test]
fn starts_answers_and_stops() {
    let Some(project) = setup() else { return };
    let mut sup = ConsoleSupervisor::start(project, app_origin().to_string()).expect("start");
    assert!(!sup.session().sid.is_empty());
    assert!(sup.session().url.starts_with("http://127.0.0.1:"));
    assert!(sup.session().pid > 0);
    assert!(until_health(&sup, true), "the console URL never answered");

    sup.stop().expect("stop");
    assert!(
        until_health(&sup, false),
        "the console still answered after stop()"
    );
}

#[test]
fn a_killed_console_is_dead_and_restarts() {
    let Some(project) = setup() else { return };
    let mut sup = ConsoleSupervisor::start(project, app_origin().to_string()).expect("start");
    assert!(until_health(&sup, true), "the console URL never answered");
    let first_sid = sup.session().sid.clone();

    kill_pid(sup.session().pid);
    assert!(
        until_health(&sup, false),
        "a killed console still looked alive"
    );
    assert!(!sup.ended(), "a crash with no finish is not an ending");

    assert!(
        sup.restart_if_dead().expect("restart"),
        "restart_if_dead did nothing"
    );
    assert_eq!(
        sup.session().sid,
        first_sid,
        "a dead console comes back on the same session, so its page and place survive"
    );
    assert!(
        until_health(&sup, true),
        "the restarted console never answered"
    );
    sup.stop().expect("stop");
}

/// What the console's `GET /state` says about `inApp`, signed in with the
/// session's own link (`http://127.0.0.1:<port>/s/<token>/`): `None` when the
/// server did not answer or the frame has no such field.
fn state_in_app(url: &str) -> Option<bool> {
    use std::io::Read;
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    let (port, path) = rest.split_once('/')?;
    let token = path.strip_prefix("s/")?.trim_end_matches('/');
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().ok()?)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let request = format!(
        "GET /state HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nCookie: p2c_console_{port}={token}\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    let body = response.split_once("\r\n\r\n")?.1;
    let frame: serde_json::Value = serde_json::from_str(body).ok()?;
    frame.get("inApp")?.as_bool()
}

#[test]
fn a_console_the_app_starts_or_restarts_says_it_is_in_the_app() {
    let Some(project) = setup() else { return };
    let origin = app_origin().to_string();
    let mut sup = ConsoleSupervisor::start(project.clone(), origin.clone()).expect("start");
    assert!(until_health(&sup, true), "the console URL never answered");
    assert_eq!(
        state_in_app(&sup.session().url),
        Some(true),
        "a console the app started serves the app's window"
    );

    // The reconnect path: the agent that opened the console is gone, so the
    // app's own `open` starts the server, without the agent's variables.
    kill_pid(sup.session().pid);
    assert!(
        until_health(&sup, false),
        "a killed console still looked alive"
    );
    assert!(sup.restart_if_dead().expect("restart"));
    assert!(
        until_health(&sup, true),
        "the restarted console never answered"
    );
    assert_eq!(
        state_in_app(&sup.session().url),
        Some(true),
        "the restarted console still serves the app's window, so the Loop boxes stay on"
    );
    sup.stop().expect("stop");

    let mut setup_page = ConsoleSupervisor::start_with_workflow(project, origin, SETUP)
        .expect("start the setup page");
    assert!(
        until_health(&setup_page, true),
        "the setup page never answered"
    );
    assert_eq!(
        state_in_app(&setup_page.session().url),
        Some(true),
        "and so does the setup page, though no agent stands behind it"
    );
    setup_page.stop().expect("stop the setup page");
}

#[test]
fn reopening_a_console_that_is_still_up_keeps_it() {
    let Some(project) = setup() else { return };
    let mut sup = ConsoleSupervisor::start(project, app_origin().to_string()).expect("start");
    assert!(until_health(&sup, true), "the console URL never answered");
    let (url, port) = (sup.session().url.clone(), sup.session().port);
    // What a health check that gave up on a busy machine leads to.
    sup.reopen()
        .expect("a running console is joined, not an error");
    assert_eq!((&sup.session().url, sup.session().port), (&url, port));
    sup.stop().expect("stop");
}

#[test]
fn stopping_a_session_by_id_never_panics() {
    let Some(project) = setup() else { return };
    // The console has nothing to stop for a session it does not know: that is
    // not a failure.
    assert_eq!(
        stop_console_session(&repo_console_dir(), &project, "no-such-session"),
        Ok(())
    );
    // A folder with no console in it is.
    let empty = temp_dir("no-console");
    let error = stop_console_session(&empty, &project, "no-such-session")
        .expect_err("no console.mjs to run");
    assert!(error.starts_with("console stop failed"), "{error}");
}

#[test]
fn a_session_stopped_by_id_stops_answering() {
    let Some(project) = setup() else { return };
    let mut sup =
        ConsoleSupervisor::start(project.clone(), app_origin().to_string()).expect("start");
    assert!(until_health(&sup, true), "the console URL never answered");
    let sid = sup.session().sid.clone();

    stop_console_session(&repo_console_dir(), &project, &sid).expect("stop by id");
    assert!(
        until_health(&sup, false),
        "the console still answered after stop_console_session()"
    );
    sup.stop().expect("a second stop is harmless");
}

#[test]
fn a_live_console_is_not_restarted() {
    let Some(project) = setup() else { return };
    let mut sup = ConsoleSupervisor::start(project, app_origin().to_string()).expect("start");
    assert!(until_health(&sup, true), "the console URL never answered");
    assert!(!sup.restart_if_dead().expect("restart check"));
    sup.stop().expect("stop");
}

#[test]
fn an_ended_session_is_never_started_again() {
    let Some(project) = setup() else { return };
    let mut sup =
        ConsoleSupervisor::start(project.clone(), app_origin().to_string()).expect("start");
    assert!(until_health(&sup, true), "the console URL never answered");
    let sid = sup.session().sid.clone();
    assert!(!sup.ended(), "a live session has not ended");

    // The agent's ending: a real finish, then its own stop (no --force).
    console(
        &project,
        &["post", "--session", &sid, "--file", "-"],
        r#"{"finish":{"headline":"All done","body":"Done."}}"#,
    );
    console(&project, &["stop", "--session", &sid], "");
    assert!(
        until_health(&sup, false),
        "the console still answered after the agent's stop"
    );
    assert!(sup.ended(), "a stop after a real finish ends the session");

    assert!(
        !sup.restart_if_dead().expect("restart check"),
        "an ended session is not started again"
    );
    assert_eq!(
        sup.reopen()
            .expect_err("reopen leaves an ended session alone"),
        SESSION_ENDED
    );
    assert_eq!(sup.session().sid, sid, "the supervisor keeps the session");
    std::thread::sleep(Duration::from_millis(500));
    assert!(!sup.health(), "the ended session's server stays down");
}
