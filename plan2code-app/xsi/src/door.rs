//! XSI's local door: an HTTP listener on 127.0.0.1, on a random port, that
//! agents (through `xsi.mjs`), the loop's quick check and later the installer
//! and the app reach. Written like the app's `announce.rs`: a `TcpListener`
//! and threads, no web library. Every call is a small JSON post carrying a key:
//! a run's agent key works for that run alone and only for `ask`, `decide`,
//! `done` and `failed`; its check key only for `check`; the door's own key,
//! in `door.json` while XSI runs, for the calls of the programs around it.

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

/// The most a request body may weigh.
pub const MAX_BODY: usize = 1024 * 1024;
/// The most a request head may weigh.
const MAX_HEAD: usize = 16 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// The longest reason a `done` or `failed` keeps.
const MAX_REASON: usize = 2000;
/// A suggestion answer holds ten suggestions with a reason each.
const MAX_SUGGEST_REASON: usize = 4000;
/// The header that carries the key.
pub const KEY_HEADER: &str = "x-xsi-key";

/// `xsi.mjs`, shipped inside the program and written out at start.
pub const TOOL_SCRIPT: &str = include_str!("../scripts/xsi.mjs");

/// Every call the door knows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Call {
    Ask,
    Decide,
    Done,
    Failed,
    Check,
    Status,
    FinishThenQuit,
    QuitNow,
    /// Undo `finish-then-quit`: turns start again and XSI stays.
    KeepRunning,
    Busy,
}

impl Call {
    fn from_path(path: &str) -> Option<Call> {
        Some(match path {
            "/ask" => Call::Ask,
            "/decide" => Call::Decide,
            "/done" => Call::Done,
            "/failed" => Call::Failed,
            "/check" => Call::Check,
            "/status" => Call::Status,
            "/finish-then-quit" => Call::FinishThenQuit,
            "/quit-now" => Call::QuitNow,
            "/keep-running" => Call::KeepRunning,
            "/busy" => Call::Busy,
            _ => return None,
        })
    }

    fn for_agent(self) -> bool {
        matches!(self, Call::Ask | Call::Decide | Call::Done | Call::Failed)
    }
}

/// Whose key a request carried.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Caller {
    /// A run's agent.
    Agent(String),
    /// A run's quick check.
    Check(String),
    /// A program holding the door's own key.
    Door,
}

/// A call that passed the key check, for the handler.
#[derive(Clone, Debug)]
pub struct Request {
    pub call: Call,
    pub caller: Caller,
    pub body: Value,
}

/// What an agent said through `done` or `failed`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signal {
    Done(String),
    Failed(String),
}

/// Answers the calls the door does not answer itself (all but `done` and
/// `failed`): `None` means the call is not offered yet, and gets 404.
pub type Handler = Arc<dyn Fn(&Request) -> Option<(u16, Value)> + Send + Sync>;

/// Answers a run's `check` call (the guard): given the run, the answer.
pub type Checker = Arc<dyn Fn(&str) -> Value + Send + Sync>;

/// Answers the Plan2Code app's `busy` call from memory: given the project's
/// folder and git's common folder for it (either may be missing), the step of
/// the run going there, or `None` when none is.
pub type Busy = Arc<dyn Fn(Option<&Path>, Option<&Path>) -> Option<String> + Send + Sync>;

/// The run going, as the `status` call tells it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunStatus {
    /// The project's name in XSI.
    pub project: String,
    /// The step it is on, or `starting` before its first.
    pub step: String,
    pub started: chrono::DateTime<chrono::Utc>,
    /// Not a run but something pressed in the window: cut off, it does not
    /// carry on by itself.
    pub window: bool,
}

/// What the `status` call tells besides XSI's version.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ControlStatus {
    pub run: Option<RunStatus>,
    /// No new turn starts: XSI quits once the run going has ended.
    pub draining: bool,
}

/// Answers the door's own calls about XSI itself (door key only): `status`,
/// `finish-then-quit`, `quit-now` and `keep-running`. The two quits come back at once, so
/// their answer goes out before XSI ends.
pub trait Control: Send + Sync {
    fn status(&self) -> ControlStatus;
    /// Start no new turn and quit once the run going has ended (at once with
    /// none).
    fn finish_then_quit(&self);
    /// Cut the run going off, to carry on later, and quit.
    fn quit_now(&self);
    /// Take back a `finish_then_quit` that has not ended XSI yet: turns start
    /// again and XSI stays (an update that stopped waiting, with Ctrl+C).
    fn keep_running(&self) {}
}

/// The version XSI tells through `status`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The `status` call's answer.
pub fn status_json(status: &ControlStatus) -> Value {
    let run = status.run.as_ref().map(|run| {
        json!({
            "project": run.project,
            "step": run.step,
            "started": run.started.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "window": run.window,
        })
    });
    json!({ "ok": true, "version": VERSION, "run": run, "draining": status.draining })
}

/// The two keys a run gets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunKeys {
    /// Given to the run's agents.
    pub agent: String,
    /// Given to the run's quick check only.
    pub check: String,
}

#[derive(Default)]
struct Keys {
    /// Agent key to run.
    agents: HashMap<String, String>,
    /// Check key to run.
    checks: HashMap<String, String>,
    /// The latest signal of each run, until taken.
    signals: HashMap<String, Signal>,
}

struct Shared {
    key: String,
    keys: Mutex<Keys>,
    handler: Mutex<Option<Handler>>,
    checker: Mutex<Option<Checker>>,
    busy: Mutex<Option<Busy>>,
    control: Mutex<Option<Arc<dyn Control>>>,
}

pub struct Door {
    port: u16,
    shared: Arc<Shared>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A random key from the OS-seeded hasher, 128 bits as hex, the way the app's
/// announce endpoint makes its token.
pub fn random_key() -> String {
    let mut out = String::new();
    for round in 0..2u8 {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u8(round);
        hasher.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
        );
        out.push_str(&format!("{:016x}", hasher.finish()));
    }
    out
}

fn same_key(a: &str, b: &str) -> bool {
    // Compared in full whatever the first difference, so timing says nothing.
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = (a.len() != b.len()) as u8;
    for i in 0..a.len().min(b.len()) {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn find_key<'a>(map: &'a HashMap<String, String>, given: &str) -> Option<&'a String> {
    map.iter()
        .find(|(key, _)| same_key(key, given))
        .map(|(_, run)| run)
}

/// A request's head and body, or the status it is refused with.
fn read_request(stream: &mut TcpStream) -> Result<(String, Vec<u8>), u16> {
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let split = loop {
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
        if buf.len() > MAX_HEAD {
            return Err(400);
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err(400),
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
        }
    };
    let head = String::from_utf8_lossy(&buf[..split]).into_owned();
    let length = header(&head, "content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    if length > MAX_BODY {
        return Err(413);
    }
    let mut body = buf[split + 4..].to_vec();
    while body.len() < length {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err(400),
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    body.truncate(length);
    Ok((head, body))
}

fn header(head: &str, name: &str) -> Option<String> {
    head.split("\r\n")
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.trim().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim().to_string())
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Error",
    }
}

fn respond(stream: &mut TcpStream, status: u16, body: &Value) {
    let text = if status == 200 {
        body.to_string()
    } else {
        String::new()
    };
    let _ = write!(
        stream,
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        reason_phrase(status),
        text.len()
    );
}

impl Shared {
    /// Check one request and answer it: the status and the body.
    fn answer(&self, head: &str, body: &[u8]) -> (u16, Value) {
        let mut parts = head.split("\r\n").next().unwrap_or("").split(' ');
        let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        let Some(call) = Call::from_path(path).filter(|_| method == "POST") else {
            return (404, Value::Null);
        };
        // A browser page sending this would be some site guessing at the port.
        if header(head, "origin").is_some() {
            return (403, Value::Null);
        }
        let Some(given) = header(head, KEY_HEADER) else {
            return (403, Value::Null);
        };
        let caller = {
            let keys = lock(&self.keys);
            if let Some(run) = find_key(&keys.agents, &given) {
                Caller::Agent(run.clone())
            } else if let Some(run) = find_key(&keys.checks, &given) {
                Caller::Check(run.clone())
            } else if same_key(&self.key, &given) {
                Caller::Door
            } else {
                return (403, Value::Null);
            }
        };
        let allowed = match &caller {
            Caller::Agent(_) => call.for_agent(),
            Caller::Check(_) => call == Call::Check,
            Caller::Door => matches!(
                call,
                Call::Status
                    | Call::FinishThenQuit
                    | Call::QuitNow
                    | Call::KeepRunning
                    | Call::Busy
            ),
        };
        if !allowed {
            return (403, Value::Null);
        }
        let Ok(body) = serde_json::from_slice::<Value>(if body.is_empty() { b"{}" } else { body })
        else {
            return (400, Value::Null);
        };
        if !body.is_object() {
            return (400, Value::Null);
        }
        if let (Call::Done | Call::Failed, Caller::Agent(run)) = (call, &caller) {
            let most = if run.starts_with("suggest-") {
                MAX_SUGGEST_REASON
            } else {
                MAX_REASON
            };
            let reason: String = body
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(most)
                .collect();
            let signal = if call == Call::Done {
                Signal::Done(reason)
            } else {
                Signal::Failed(reason)
            };
            lock(&self.keys).signals.insert(run.clone(), signal);
            return (200, json!({ "ok": true, "saved": true }));
        }
        if let (Call::Check, Caller::Check(run)) = (call, &caller) {
            if let Some(checker) = lock(&self.checker).clone() {
                return (200, checker(run));
            }
        }
        if let (Call::Busy, Caller::Door) = (call, &caller) {
            if let Some(busy) = lock(&self.busy).clone() {
                let path = |key: &str| {
                    body.get(key)
                        .and_then(Value::as_str)
                        .filter(|text| !text.trim().is_empty())
                        .map(PathBuf::from)
                };
                let (folder, common) = (path("folder"), path("commonDir"));
                return (
                    200,
                    match busy(folder.as_deref(), common.as_deref()) {
                        Some(step) => json!({ "ok": true, "busy": true, "step": step }),
                        None => json!({ "ok": true, "busy": false }),
                    },
                );
            }
        }
        if let (
            Call::Status | Call::FinishThenQuit | Call::QuitNow | Call::KeepRunning,
            Caller::Door,
        ) = (call, &caller)
        {
            if let Some(control) = lock(&self.control).clone() {
                return (
                    200,
                    match call {
                        Call::Status => status_json(&control.status()),
                        Call::FinishThenQuit => {
                            control.finish_then_quit();
                            json!({ "ok": true, "accepted": true })
                        }
                        Call::KeepRunning => {
                            control.keep_running();
                            json!({ "ok": true, "accepted": true })
                        }
                        _ => {
                            control.quit_now();
                            json!({ "ok": true, "accepted": true })
                        }
                    },
                );
            }
        }
        let handler = lock(&self.handler).clone();
        let request = Request { call, caller, body };
        handler
            .and_then(|run| run(&request))
            .unwrap_or((404, Value::Null))
    }
}

impl Door {
    /// Listen on a random loopback port.
    pub fn start() -> Result<Arc<Door>, String> {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let shared = Arc::new(Shared {
            key: random_key(),
            keys: Mutex::new(Keys::default()),
            handler: Mutex::new(None),
            checker: Mutex::new(None),
            busy: Mutex::new(None),
            control: Mutex::new(None),
        });
        let serving = Arc::clone(&shared);
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let shared = Arc::clone(&serving);
                thread::spawn(move || {
                    let (status, body) = match read_request(&mut stream) {
                        Ok((head, body)) => shared.answer(&head, &body),
                        Err(status) => (status, Value::Null),
                    };
                    respond(&mut stream, status, &body);
                });
            }
        });
        Ok(Arc::new(Door { port, shared }))
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// What `XSI_DOOR` holds: the door's address.
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// The door's own key, for `door.json`.
    pub fn key(&self) -> &str {
        &self.shared.key
    }

    /// Give `run` its keys (new ones replace any it had).
    pub fn open_run(&self, run: &str) -> RunKeys {
        let keys = RunKeys {
            agent: random_key(),
            check: random_key(),
        };
        let mut all = lock(&self.shared.keys);
        all.agents.retain(|_, r| r != run);
        all.checks.retain(|_, r| r != run);
        all.signals.remove(run);
        all.agents.insert(keys.agent.clone(), run.to_string());
        all.checks.insert(keys.check.clone(), run.to_string());
        keys
    }

    /// Take `run`'s keys away: nothing more is heard from it.
    pub fn close_run(&self, run: &str) {
        let mut all = lock(&self.shared.keys);
        all.agents.retain(|_, r| r != run);
        all.checks.retain(|_, r| r != run);
        all.signals.remove(run);
    }

    /// The latest `done` or `failed` of `run`, once.
    pub fn take_signal(&self, run: &str) -> Option<Signal> {
        lock(&self.shared.keys).signals.remove(run)
    }

    /// Answer the calls beyond `done` and `failed` with `handler`.
    pub fn set_handler(&self, handler: Handler) {
        *lock(&self.shared.handler) = Some(handler);
    }

    /// Answer every run's `check` call with `checker` (the guard).
    pub fn set_checker(&self, checker: Checker) {
        *lock(&self.shared.checker) = Some(checker);
    }

    /// Answer the `busy` call (door key only) with `busy`.
    pub fn set_busy(&self, busy: Busy) {
        *lock(&self.shared.busy) = Some(busy);
    }

    /// Answer `status`, `finish-then-quit` and `quit-now` (door key only)
    /// with `control`.
    pub fn set_control(&self, control: Arc<dyn Control>) {
        *lock(&self.shared.control) = Some(control);
    }

    /// Write the port and the door's own key to `file` (through a temporary
    /// file, so a reader never sees half of it).
    pub fn write_file(&self, file: &Path) -> std::io::Result<()> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let temp = file.with_extension("json.tmp");
        let text = json!({ "schema": 1, "port": self.port, "key": self.shared.key }).to_string();
        let _ = std::fs::remove_file(&temp);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        // The key is for this person's programs only.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&temp)?.write_all(text.as_bytes())?;
        std::fs::rename(&temp, file)
    }
}

pub use crate::store::xsi_home;

/// `door.json` in XSI's folder.
pub fn door_file(home: &Path) -> PathBuf {
    home.join("door.json")
}

/// Take `door.json` away at exit. A missing file is fine.
pub fn remove_door_file(file: &Path) {
    let _ = std::fs::remove_file(file);
}

/// Write `xsi.mjs` to `<home>/tools/xsi.mjs` when its text differs from the
/// one built in, and return its full path.
pub fn install_tool(home: &Path) -> std::io::Result<PathBuf> {
    let file = home.join("tools").join("xsi.mjs");
    if std::fs::read_to_string(&file).ok().as_deref() != Some(TOOL_SCRIPT) {
        std::fs::create_dir_all(file.parent().unwrap_or(home))?;
        let temp = file.with_extension("mjs.tmp");
        std::fs::write(&temp, TOOL_SCRIPT)?;
        std::fs::rename(&temp, &file)?;
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One raw request to the door: the status and the body.
    fn send(door: &Door, path: &str, key: Option<&str>, body: &str, extra: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", door.port())).unwrap();
        let key = key
            .map(|k| format!("{KEY_HEADER}: {k}\r\n"))
            .unwrap_or_default();
        write!(
            stream,
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{key}{extra}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        let status = answer
            .split(' ')
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let body = answer
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default();
        (status, body)
    }

    #[test]
    fn an_agent_key_saves_its_own_runs_signal() {
        let door = Door::start().unwrap();
        let one = door.open_run("1");
        let two = door.open_run("2");
        let (status, body) = send(
            &door,
            "/done",
            Some(&one.agent),
            r#"{"reason":"built it"}"#,
            "",
        );
        assert_eq!(status, 200, "{body}");
        assert_eq!(door.take_signal("1"), Some(Signal::Done("built it".into())));
        assert_eq!(door.take_signal("1"), None);
        assert_eq!(door.take_signal("2"), None);
        assert_eq!(
            send(&door, "/failed", Some(&two.agent), r#"{"reason":"no"}"#, "").0,
            200
        );
        assert_eq!(door.take_signal("2"), Some(Signal::Failed("no".into())));
    }

    #[test]
    fn a_suggestion_answer_may_be_longer_than_any_other() {
        let door = Door::start().unwrap();
        let long = format!(r#"{{"reason":"{}"}}"#, "x".repeat(5000));
        let suggest = door.open_run("suggest-abc");
        assert_eq!(send(&door, "/done", Some(&suggest.agent), &long, "").0, 200);
        let Some(Signal::Done(kept)) = door.take_signal("suggest-abc") else {
            panic!("no signal");
        };
        assert_eq!(kept.len(), 4000);
        for id in ["test-abc", "run-1"] {
            let other = door.open_run(id);
            assert_eq!(send(&door, "/done", Some(&other.agent), &long, "").0, 200);
            let Some(Signal::Done(kept)) = door.take_signal(id) else {
                panic!("no signal");
            };
            assert_eq!(kept.len(), 2000, "{id}");
        }
    }

    #[test]
    fn a_wrong_or_missing_key_gets_403_with_no_detail() {
        let door = Door::start().unwrap();
        let keys = door.open_run("1");
        let (status, body) = send(&door, "/done", Some("not-the-key"), "{}", "");
        assert_eq!((status, body.as_str()), (403, ""));
        assert_eq!(send(&door, "/done", None, "{}", "").0, 403);
        // The right key for the wrong call.
        assert_eq!(send(&door, "/check", Some(&keys.agent), "{}", "").0, 403);
        assert_eq!(send(&door, "/done", Some(&keys.check), "{}", "").0, 403);
        assert_eq!(send(&door, "/status", Some(&keys.agent), "{}", "").0, 403);
        assert_eq!(send(&door, "/done", Some(door.key()), "{}", "").0, 403);
        // A browser page is never let in.
        assert_eq!(
            send(
                &door,
                "/done",
                Some(&keys.agent),
                "{}",
                "Origin: http://evil.example\r\n"
            )
            .0,
            403
        );
        // A closed run's key no longer works.
        door.close_run("1");
        assert_eq!(send(&door, "/done", Some(&keys.agent), "{}", "").0, 403);
        assert_eq!(door.take_signal("1"), None);
    }

    #[test]
    fn unknown_calls_get_404_and_big_bodies_413() {
        let door = Door::start().unwrap();
        let keys = door.open_run("1");
        assert_eq!(send(&door, "/nope", Some(&keys.agent), "{}", "").0, 404);
        // Known, but nothing answers it yet.
        assert_eq!(send(&door, "/ask", Some(&keys.agent), "{}", "").0, 404);
        // Refused on its length alone, before any of the body is read.
        let mut stream = TcpStream::connect(("127.0.0.1", door.port())).unwrap();
        write!(
            stream,
            "POST /done HTTP/1.1\r\n{KEY_HEADER}: {}\r\nContent-Length: {}\r\n\r\n",
            keys.agent,
            MAX_BODY + 1
        )
        .unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        assert!(answer.starts_with("HTTP/1.1 413 "), "{answer}");
        assert_eq!(send(&door, "/done", Some(&keys.agent), "[1]", "").0, 400);
        assert_eq!(send(&door, "/done", Some(&keys.agent), "{", "").0, 400);
    }

    #[test]
    fn the_handler_answers_the_other_calls_for_the_right_callers() {
        let door = Door::start().unwrap();
        let keys = door.open_run("7");
        door.set_handler(Arc::new(|request: &Request| {
            Some((200, json!({ "call": format!("{:?}", request.call), "caller": format!("{:?}", request.caller) })))
        }));
        let (status, body) = send(&door, "/check", Some(&keys.check), "{}", "");
        assert_eq!(status, 200);
        assert!(body.contains("Check(\\\"7\\\")"), "{body}");
        let (status, body) = send(&door, "/status", Some(door.key()), "", "");
        assert_eq!(status, 200);
        assert!(body.contains("Door"), "{body}");
    }

    #[test]
    fn busy_answers_the_door_key_only_with_the_step_or_no() {
        let door = Door::start().unwrap();
        let keys = door.open_run("7");
        // Not offered yet: the same 404 as before.
        assert_eq!(send(&door, "/busy", Some(door.key()), "{}", "").0, 404);
        door.set_busy(Arc::new(|folder: Option<&Path>, common: Option<&Path>| {
            (folder == Some(Path::new("/p")) || common == Some(Path::new("/p/.git")))
                .then(|| "Build".to_string())
        }));
        let ask = |body: &str| {
            let (status, text) = send(&door, "/busy", Some(door.key()), body, "");
            assert_eq!(status, 200, "{text}");
            serde_json::from_str::<Value>(&text).unwrap()
        };
        assert_eq!(
            ask(r#"{"folder":"/p"}"#),
            json!({"ok": true, "busy": true, "step": "Build"})
        );
        assert_eq!(
            ask(r#"{"folder":"/q","commonDir":"/p/.git"}"#)["busy"],
            true
        );
        assert_eq!(
            ask(r#"{"folder":"/q"}"#),
            json!({"ok": true, "busy": false})
        );
        assert_eq!(ask("{}")["busy"], false);
        // A run's keys and no key are refused.
        assert_eq!(send(&door, "/busy", Some(&keys.agent), "{}", "").0, 403);
        assert_eq!(send(&door, "/busy", Some(&keys.check), "{}", "").0, 403);
        assert_eq!(send(&door, "/busy", None, "{}", "").0, 403);
    }

    /// A stand-in for XSI: what it tells, and which quits it was asked for.
    #[derive(Default)]
    struct FakeControl {
        status: Mutex<ControlStatus>,
        asked: Mutex<Vec<&'static str>>,
    }

    impl Control for FakeControl {
        fn status(&self) -> ControlStatus {
            lock(&self.status).clone()
        }
        fn finish_then_quit(&self) {
            lock(&self.asked).push("finish-then-quit");
        }
        fn quit_now(&self) {
            lock(&self.asked).push("quit-now");
        }
        fn keep_running(&self) {
            lock(&self.asked).push("keep-running");
        }
    }

    #[test]
    fn keep_running_takes_back_a_finish_then_quit_for_the_door_key_only() {
        let door = Door::start().unwrap();
        let keys = door.open_run("7");
        let control = Arc::new(FakeControl::default());
        door.set_control(Arc::clone(&control) as Arc<dyn Control>);
        let (status, body) = send(&door, "/keep-running", Some(door.key()), "{}", "");
        assert_eq!(status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({ "ok": true, "accepted": true })
        );
        assert_eq!(*lock(&control.asked), vec!["keep-running"]);
        for key in [keys.agent.as_str(), keys.check.as_str(), "wrong"] {
            assert_eq!(send(&door, "/keep-running", Some(key), "{}", "").0, 403);
        }
        assert_eq!(send(&door, "/keep-running", None, "{}", "").0, 403);
        assert_eq!(lock(&control.asked).len(), 1);
    }

    #[test]
    fn the_door_key_asks_for_status_and_the_two_quits() {
        let door = Door::start().unwrap();
        let keys = door.open_run("7");
        // Not offered yet: the same 404 as before.
        assert_eq!(send(&door, "/status", Some(door.key()), "{}", "").0, 404);
        let control = Arc::new(FakeControl::default());
        door.set_control(Arc::clone(&control) as Arc<dyn Control>);
        let ask = |path: &str| {
            let (status, text) = send(&door, path, Some(door.key()), "", "");
            assert_eq!(status, 200, "{text}");
            serde_json::from_str::<Value>(&text).unwrap()
        };
        assert_eq!(
            ask("/status"),
            json!({"ok": true, "version": VERSION, "run": null, "draining": false})
        );
        let started = chrono::DateTime::parse_from_rfc3339("2026-12-19T02:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        *lock(&control.status) = ControlStatus {
            run: Some(RunStatus {
                project: "kiln".into(),
                step: "build".into(),
                started,
                window: false,
            }),
            draining: true,
        };
        assert_eq!(
            ask("/status"),
            json!({
                "ok": true,
                "version": VERSION,
                "run": {"project": "kiln", "step": "build", "started": "2026-12-19T02:00:00Z", "window": false},
                "draining": true,
            })
        );
        assert_eq!(VERSION, env!("CARGO_PKG_VERSION"));
        assert_eq!(
            ask("/finish-then-quit"),
            json!({"ok": true, "accepted": true})
        );
        assert_eq!(ask("/quit-now"), json!({"ok": true, "accepted": true}));
        assert_eq!(*lock(&control.asked), ["finish-then-quit", "quit-now"]);
        // A run's keys, a wrong key and no key are refused, and ask nothing.
        for path in ["/status", "/finish-then-quit", "/quit-now"] {
            assert_eq!(send(&door, path, Some(&keys.agent), "{}", "").0, 403);
            assert_eq!(send(&door, path, Some(&keys.check), "{}", "").0, 403);
            assert_eq!(send(&door, path, Some("not-the-key"), "{}", "").0, 403);
            assert_eq!(send(&door, path, None, "{}", "").0, 403);
            assert_eq!(
                send(
                    &door,
                    path,
                    Some(door.key()),
                    "{}",
                    "Origin: http://evil.example\r\n"
                )
                .0,
                403
            );
        }
        assert_eq!(lock(&control.asked).len(), 2);
    }

    #[test]
    fn door_json_and_the_tool_script() {
        let home = std::env::temp_dir().join(format!("xsi-door-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let door = Door::start().unwrap();
        let file = door_file(&home);
        door.write_file(&file).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(saved["port"], door.port());
        assert_eq!(saved["key"], door.key());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        remove_door_file(&file);
        assert!(!file.exists());
        remove_door_file(&file);

        let tool = install_tool(&home).unwrap();
        assert_eq!(tool, home.join("tools").join("xsi.mjs"));
        assert_eq!(std::fs::read_to_string(&tool).unwrap(), TOOL_SCRIPT);
        std::fs::write(&tool, "old").unwrap();
        install_tool(&home).unwrap();
        assert_eq!(std::fs::read_to_string(&tool).unwrap(), TOOL_SCRIPT);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// Run the installed `xsi.mjs` with these variables; its exit code and output.
    fn tool(home: &Path, args: &[&str], env: &[(&str, &str)]) -> (i32, String) {
        let file = install_tool(home).unwrap();
        let mut command = std::process::Command::new("node");
        command.arg(&file).args(args);
        command.env_remove("XSI_DOOR").env_remove("XSI_KEY");
        for (key, value) in env {
            command.env(key, value);
        }
        let out = command.output().expect("node runs");
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).trim().to_string(),
        )
    }

    #[test]
    fn the_tool_signals_through_the_door() {
        let home = std::env::temp_dir().join(format!("xsi-tool-{}", std::process::id()));
        let door = Door::start().unwrap();
        let keys = door.open_run("3");
        let url = door.url();
        let env = [("XSI_DOOR", url.as_str()), ("XSI_KEY", keys.agent.as_str())];
        let (code, said) = tool(&home, &["done", "all", "tasks", "built"], &env);
        assert_eq!(code, 0, "{said}");
        assert_eq!(said.lines().count(), 1);
        assert_eq!(
            door.take_signal("3"),
            Some(Signal::Done("all tasks built".into()))
        );
        assert_eq!(tool(&home, &["failed", "tests fail"], &env).0, 0);
        assert_eq!(
            door.take_signal("3"),
            Some(Signal::Failed("tests fail".into()))
        );
        // Wrong use: no reason, an unknown word, no variables, a refused key.
        assert_eq!(tool(&home, &["done"], &env).0, 2);
        assert_eq!(tool(&home, &["finish", "x"], &env).0, 2);
        assert_eq!(tool(&home, &["done", "x"], &[]).0, 2);
        assert_eq!(
            tool(
                &home,
                &["done", "x"],
                &[("XSI_DOOR", url.as_str()), ("XSI_KEY", "wrong")]
            )
            .0,
            2
        );
        // Nobody listening.
        let gone = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let dead = format!("http://127.0.0.1:{}", gone.local_addr().unwrap().port());
        drop(gone);
        assert_eq!(
            tool(
                &home,
                &["done", "x"],
                &[("XSI_DOOR", dead.as_str()), ("XSI_KEY", "k")]
            )
            .0,
            3
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_check_runs_through_the_door_from_a_key_file_with_spaces() {
        let home = std::env::temp_dir().join(format!("xsi check home {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let door = Door::start().unwrap();
        let good = door.open_run("good");
        let bad = door.open_run("bad");
        door.set_checker(Arc::new(|run: &str| {
            if run == "good" {
                json!({ "ok": true, "passed": true, "line": "XSI check passed." })
            } else {
                json!({ "ok": true, "passed": false, "line": "XSI check: .env looks like an environment file by its name.\nNothing may be committed." })
            }
        }));
        let script = install_tool(&home).unwrap();
        let good_file =
            crate::guard::write_check_file(&home, "good", &door.url(), &good.check).unwrap();
        let bad_file =
            crate::guard::write_check_file(&home, "bad", &door.url(), &bad.check).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&good_file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // Run as the loop runs its quick check: through cmd /C or sh -c.
        let folder = home.join("a copy");
        std::fs::create_dir_all(&folder).unwrap();
        let limit = Duration::from_secs(60);
        let run = plan2code_app_lib::loop_tools::quick_check(
            &folder,
            &crate::guard::check_command(&script, &good_file),
            limit,
        );
        assert!(run.ok, "{}", run.output);
        assert_eq!(run.output.trim(), "XSI check passed.");
        let run = plan2code_app_lib::loop_tools::quick_check(
            &folder,
            &crate::guard::check_command(&script, &bad_file),
            limit,
        );
        assert_eq!(run.code, Some(1), "{}", run.output);
        assert_eq!(run.output.trim().lines().count(), 1, "{}", run.output);
        assert!(run.output.contains(".env"), "{}", run.output);
        // An agent key in the file is refused, and no file at all is no pass.
        let wrong =
            crate::guard::write_check_file(&home, "wrong", &door.url(), &good.agent).unwrap();
        assert_eq!(tool(&home, &["check", &wrong.to_string_lossy()], &[]).0, 1);
        assert_eq!(
            tool(
                &home,
                &["check", &home.join("none.json").to_string_lossy()],
                &[]
            )
            .0,
            1
        );
        assert_eq!(tool(&home, &["check"], &[]).0, 2);
        // The agent's own variables play no part.
        let env = [
            ("XSI_DOOR", "http://127.0.0.1:1"),
            ("XSI_KEY", good.check.as_str()),
        ];
        assert_eq!(
            tool(&home, &["check", &good_file.to_string_lossy()], &env).0,
            0
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn keys_differ() {
        let (a, b) = (random_key(), random_key());
        assert_eq!(a.len(), 32);
        assert_ne!(a, b);
    }
}
