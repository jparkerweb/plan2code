//! Whether XSI is running on a project right now (FR-16), asked before a loop
//! starts so the confirm can say so. XSI writes `door.json` (its port and its
//! own key, readable by this account only) while it runs; no file means no
//! XSI, at once. Otherwise one `busy` call at its door, with at most two
//! seconds in all. Anything but a clear yes is `None`: the loop starts exactly
//! as it would without XSI.
//!
//! The same door answers `status` too, asked before the app's own updates
//! (Task 14.11): the run going, if any, so the page can ask whether to update
//! after the run or now. Every failure there is `None` as well.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::loop_mark;

/// The most the question may take, all of it.
pub const BUDGET: Duration = Duration::from_secs(2);
/// The longest answer read.
const MAX_ANSWER: usize = 64 * 1024;

/// XSI's `door.json`: in `PLAN2CODE_XSI_HOME` when set, else
/// `~/.plan2code/xsi/` (XSI's own `store::xsi_home`).
pub fn door_file() -> Option<PathBuf> {
    let home = match std::env::var_os("PLAN2CODE_XSI_HOME").filter(|v| !v.is_empty()) {
        Some(folder) => PathBuf::from(folder),
        None => std::env::home_dir()?.join(".plan2code").join("xsi"),
    };
    Some(home.join("door.json"))
}

/// The step XSI's run on `project` is at, or `None` when XSI is not running
/// there or cannot say within two seconds.
pub fn xsi_busy(project: &Path) -> Option<String> {
    xsi_busy_with(&door_file()?, project, BUDGET)
}

/// [`xsi_busy`] with a given `door.json` and budget.
pub fn xsi_busy_with(door: &Path, project: &Path, budget: Duration) -> Option<String> {
    let deadline = Instant::now() + budget;
    let (port, key) = read_door(door)?;
    let folder = std::fs::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    let common = loop_mark::common_dir_within(&folder, left(deadline)?);
    let body = json!({ "folder": folder, "commonDir": common }).to_string();
    let answer = ask(port, &key, "/busy", &body, deadline)?;
    read_answer(&answer)
}

/// The run XSI has going, from its `status` call: the project's name and the
/// step it is at.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct XsiRun {
    pub project: String,
    pub step: String,
}

/// The run XSI has going, or `None` when it has none, is not running or
/// cannot say within two seconds.
pub fn xsi_run() -> Option<XsiRun> {
    xsi_run_with(&door_file()?, BUDGET)
}

/// [`xsi_run`] with a given `door.json` and budget.
pub fn xsi_run_with(door: &Path, budget: Duration) -> Option<XsiRun> {
    let deadline = Instant::now() + budget;
    let (port, key) = read_door(door)?;
    let answer = ask(port, &key, "/status", "{}", deadline)?;
    read_status(&answer)
}

// The port and key `door.json` holds, or `None` for a missing or odd file.
fn read_door(door: &Path) -> Option<(u16, String)> {
    let text = std::fs::read_to_string(door).ok()?;
    let saved: Value = serde_json::from_str(&text).ok()?;
    let port = u16::try_from(saved.get("port")?.as_u64()?).ok()?;
    let key = saved.get("key")?.as_str()?.to_string();
    if key.is_empty() || key.contains(['\r', '\n']) {
        return None;
    }
    Some((port, key))
}

// The time still left, or `None` once it is up.
fn left(deadline: Instant) -> Option<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
}

// One POST of `body` to `call` at the door, every part of it within
// `deadline`. The whole answer as text, or `None`.
fn ask(port: u16, key: &str, call: &str, body: &str, deadline: Instant) -> Option<String> {
    let at = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&at, left(deadline)?).ok()?;
    stream.set_write_timeout(Some(left(deadline)?)).ok()?;
    write!(
        stream,
        "POST {call} HTTP/1.1\r\nHost: 127.0.0.1\r\nx-xsi-key: {key}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .ok()?;
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        stream.set_read_timeout(Some(left(deadline)?)).ok()?;
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                bytes.extend_from_slice(&chunk[..n]);
                if bytes.len() > MAX_ANSWER {
                    return None;
                }
                if complete(&bytes) {
                    break;
                }
            }
            Err(_) => return None,
        }
    }
    String::from_utf8(bytes).ok()
}

// The head is in and as much body as its Content-Length says.
fn complete(bytes: &[u8]) -> bool {
    let Some(at) = bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
        return false;
    };
    let head = String::from_utf8_lossy(&bytes[..at]);
    let length = head
        .split("\r\n")
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok());
    length.is_some_and(|length| bytes.len() >= at + 4 + length)
}

// The JSON body of a 200 answer, or `None`.
fn answer_json(answer: &str) -> Option<Value> {
    let (head, body) = answer.split_once("\r\n\r\n")?;
    let status = head.split(' ').nth(1)?;
    if status != "200" {
        return None;
    }
    serde_json::from_str(body).ok()
}

// A short, printable copy of `field` in `value`: trimmed, no control
// characters, 80 characters at most, `""` when missing.
fn short_text(value: &Value, field: &str) -> String {
    let text = value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    text.chars().filter(|c| !c.is_control()).take(80).collect()
}

// A step as the lines show it: an empty one reads as starting.
fn step_or_starting(step: String) -> String {
    if step.is_empty() {
        "starting".to_string()
    } else {
        step
    }
}

// A 200 whose JSON says `busy: true` gives its step; anything else is `None`.
fn read_answer(answer: &str) -> Option<String> {
    let value = answer_json(answer)?;
    if value.get("busy")?.as_bool()? {
        Some(step_or_starting(short_text(&value, "step")))
    } else {
        None
    }
}

// A 200 whose JSON holds a `run` object gives that run; `run: null`, an
// `ok: false` and anything else are `None`.
fn read_status(answer: &str) -> Option<XsiRun> {
    let value = answer_json(answer)?;
    if value.get("ok").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let run = value.get("run").filter(|run| run.is_object())?;
    Some(XsiRun {
        project: short_text(run, "project"),
        step: step_or_starting(short_text(run, "step")),
    })
}

/// The one line the loop's confirm adds while XSI is running on the project.
pub fn notice_line(step: &str) -> String {
    format!(
        "XSI is working on this project in its own copy (step: {step}). Tests that share a port or a database may disturb each other. You can go ahead."
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::thread;

    static NEXT: AtomicU32 = AtomicU32::new(1);

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "plan2code-xsi-busy-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn door_json(dir: &Path, port: u16) -> PathBuf {
        let file = dir.join("door.json");
        std::fs::write(
            &file,
            json!({ "schema": 1, "port": port, "key": "k1" }).to_string(),
        )
        .unwrap();
        file
    }

    // A door that answers every request with `reply` (or never, with `None`),
    // and hands back the request it read.
    fn fake_door(reply: Option<&'static str>) -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut got = Vec::new();
            let mut chunk = [0u8; 4096];
            while !complete(&got) {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => got.extend_from_slice(&chunk[..n]),
                }
            }
            match reply {
                Some(reply) => {
                    let _ = stream.write_all(reply.as_bytes());
                }
                None => thread::sleep(Duration::from_secs(4)),
            }
            String::from_utf8_lossy(&got).into_owned()
        });
        (port, handle)
    }

    fn ok(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn no_door_file_is_none_at_once() {
        let dir = scratch();
        let started = Instant::now();
        assert_eq!(xsi_busy_with(&dir.join("door.json"), &dir, BUDGET), None);
        assert!(started.elapsed() < Duration::from_millis(200));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_broken_door_file_or_a_dead_port_is_none() {
        let dir = scratch();
        let file = dir.join("door.json");
        std::fs::write(&file, "{ not json").unwrap();
        assert_eq!(xsi_busy_with(&file, &dir, BUDGET), None);
        std::fs::write(&file, r#"{"port":"x","key":"k"}"#).unwrap();
        assert_eq!(xsi_busy_with(&file, &dir, BUDGET), None);
        // A port nobody listens on: a listener taken and let go.
        let port = TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let file = door_json(&dir, port);
        let started = Instant::now();
        assert_eq!(xsi_busy_with(&file, &dir, BUDGET), None);
        assert!(started.elapsed() <= BUDGET + Duration::from_millis(500));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_door_that_never_answers_takes_two_seconds_at_most() {
        let dir = scratch();
        let (port, _door) = fake_door(None);
        let file = door_json(&dir, port);
        let started = Instant::now();
        assert_eq!(xsi_busy_with(&file, &dir, BUDGET), None);
        let took = started.elapsed();
        assert!(took <= BUDGET + Duration::from_millis(500), "{took:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nonsense_and_refusals_are_none() {
        let dir = scratch();
        for reply in [
            "garbage with no head",
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello",
            "HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n{\"busy\":\"yes\"}",
        ] {
            let (port, door) = fake_door(Some(reply));
            let file = door_json(&dir, port);
            assert_eq!(xsi_busy_with(&file, &dir, BUDGET), None, "{reply}");
            let _ = door.join();
        }
        let (port, door) = fake_door(Some(Box::leak(
            ok(r#"{"ok":true,"busy":false}"#).into_boxed_str(),
        )));
        assert_eq!(xsi_busy_with(&door_json(&dir, port), &dir, BUDGET), None);
        let _ = door.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn yes_gives_the_step_and_the_request_carries_the_key_and_folder() {
        let dir = scratch();
        let (port, door) = fake_door(Some(Box::leak(
            ok(r#"{"ok":true,"busy":true,"step":"build"}"#).into_boxed_str(),
        )));
        let file = door_json(&dir, port);
        assert_eq!(xsi_busy_with(&file, &dir, BUDGET).as_deref(), Some("build"));
        let request = door.join().unwrap();
        assert!(request.starts_with("POST /busy HTTP/1.1\r\n"), "{request}");
        assert!(request.contains("x-xsi-key: k1\r\n"), "{request}");
        let body: Value = serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
        let folder = std::fs::canonicalize(&dir).unwrap();
        assert_eq!(body["folder"], json!(folder));
        // An empty step reads as starting.
        let (port, door) = fake_door(Some(Box::leak(
            ok(r#"{"ok":true,"busy":true,"step":""}"#).into_boxed_str(),
        )));
        assert_eq!(
            xsi_busy_with(&door_json(&dir, port), &dir, BUDGET).as_deref(),
            Some("starting")
        );
        let _ = door.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_with_no_door_file_or_a_broken_one_is_none_at_once() {
        let dir = scratch();
        let started = Instant::now();
        assert_eq!(xsi_run_with(&dir.join("door.json"), BUDGET), None);
        let file = dir.join("door.json");
        std::fs::write(&file, "{ not json").unwrap();
        assert_eq!(xsi_run_with(&file, BUDGET), None);
        std::fs::write(&file, r#"{"port":1,"key":""}"#).unwrap();
        assert_eq!(xsi_run_with(&file, BUDGET), None);
        assert!(started.elapsed() < Duration::from_millis(200));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_from_a_door_that_never_answers_takes_two_seconds_at_most() {
        let dir = scratch();
        let (port, _door) = fake_door(None);
        let file = door_json(&dir, port);
        let started = Instant::now();
        assert_eq!(xsi_run_with(&file, BUDGET), None);
        let took = started.elapsed();
        assert!(took <= BUDGET + Duration::from_millis(500), "{took:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_with_bad_json_no_run_or_a_refusal_is_none() {
        let dir = scratch();
        for reply in [
            "garbage with no head",
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{ not js}",
        ] {
            let (port, door) = fake_door(Some(reply));
            assert_eq!(
                xsi_run_with(&door_json(&dir, port), BUDGET),
                None,
                "{reply}"
            );
            let _ = door.join();
        }
        for body in [
            r#"{"ok":true,"version":"3.4.4","run":null,"draining":false}"#,
            r#"{"ok":true,"version":"3.4.4","draining":false}"#,
            r#"{"ok":true,"version":"3.4.4","run":"build","draining":false}"#,
            r#"{"ok":false,"run":{"project":"web","step":"build"}}"#,
        ] {
            let (port, door) = fake_door(Some(Box::leak(ok(body).into_boxed_str())));
            assert_eq!(xsi_run_with(&door_json(&dir, port), BUDGET), None, "{body}");
            let _ = door.join();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_with_a_run_gives_its_project_and_step_and_carries_the_key() {
        let dir = scratch();
        let (port, door) = fake_door(Some(Box::leak(
            ok(r#"{"ok":true,"version":"3.4.4","run":{"project":"web","step":"build","started":"2026-12-19T10:00:00Z"},"draining":false}"#)
                .into_boxed_str(),
        )));
        assert_eq!(
            xsi_run_with(&door_json(&dir, port), BUDGET),
            Some(XsiRun {
                project: "web".to_string(),
                step: "build".to_string()
            })
        );
        let request = door.join().unwrap();
        assert!(
            request.starts_with("POST /status HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(request.contains("x-xsi-key: k1\r\n"), "{request}");
        // An empty step reads as starting, as `busy` says it.
        let (port, door) = fake_door(Some(Box::leak(
            ok(r#"{"ok":true,"run":{"project":"web","step":""},"draining":true}"#).into_boxed_str(),
        )));
        assert_eq!(
            xsi_run_with(&door_json(&dir, port), BUDGET).map(|run| run.step),
            Some("starting".to_string())
        );
        let _ = door.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_notice_names_the_step() {
        let line = notice_line("build");
        assert!(line.starts_with("XSI is working on this project in its own copy (step: build)."));
        assert!(line.contains("You can go ahead."));
    }
}
