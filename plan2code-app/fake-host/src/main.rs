//! A stand-in for a code host's command line tool (`gh`) in the app's tests: it
//! answers from a script the test writes, and touches no network.
//!
//! `FAKE_HOST_SCRIPT` names the script file, JSON (this shape is the contract
//! the app's tests rely on):
//!
//! ```json
//! {
//!   "log": "<path>",
//!   "calls": [
//!     { "match": ["pr", "checks"], "exit": 0, "stdout": "...", "stderr": "...", "times": 1 }
//!   ]
//! }
//! ```
//!
//! Each run appends its arguments to `log` as one JSON line, then answers with
//! the first entry of `calls` whose `match` words begin the arguments and whose
//! `times` is not used up. `times` absent means always; `exit` absent means 0.
//! Uses are counted in `<script>.used`, a file beside the script, so a test that
//! rewrites the script to change the answers also starts the counts again by
//! deleting that file.
//!
//! With no entry left it says `fake-host: no answer for <arguments>` on stderr
//! and exits 99. A script that is missing or does not read exits 98.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::process::exit;

use serde_json::{json, Value};

/// The place in `calls` of the entry that answers `args`, given how often each
/// was used.
fn answer(calls: &[Value], used: &[u64], args: &[String]) -> Option<usize> {
    calls.iter().enumerate().position(|(at, call)| {
        let words = call["match"].as_array().map_or(&[][..], Vec::as_slice);
        let begins = words.len() <= args.len()
            && words
                .iter()
                .zip(args)
                .all(|(word, arg)| word.as_str() == Some(arg));
        let left = call["times"]
            .as_u64()
            .is_none_or(|times| used.get(at).copied().unwrap_or(0) < times);
        begins && left
    })
}

fn fail(why: &str) -> ! {
    eprintln!("fake-host: {why}");
    exit(98);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Ok(path) = std::env::var("FAKE_HOST_SCRIPT") else {
        fail("FAKE_HOST_SCRIPT is not set");
    };
    let script: Value = match fs::read_to_string(&path).map(|text| serde_json::from_str(&text)) {
        Ok(Ok(script)) => script,
        Ok(Err(e)) => fail(&format!("the script does not read: {e}")),
        Err(e) => fail(&format!("the script cannot be opened: {e}")),
    };
    if let Some(log) = script["log"].as_str() {
        let line = format!("{}\n", json!(args));
        let written = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .and_then(|mut file| file.write_all(line.as_bytes()));
        if let Err(e) = written {
            fail(&format!("the log cannot be written: {e}"));
        }
    }
    let calls = script["calls"].as_array().cloned().unwrap_or_default();
    let counts = format!("{path}.used");
    let mut used: Vec<u64> = fs::read_to_string(&counts)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    used.resize(calls.len(), 0);
    let Some(at) = answer(&calls, &used, &args) else {
        eprintln!("fake-host: no answer for {}", args.join(" "));
        exit(99);
    };
    used[at] += 1;
    if let Err(e) = fs::write(&counts, json!(used).to_string()) {
        fail(&format!("the counts cannot be written: {e}"));
    }
    print!("{}", calls[at]["stdout"].as_str().unwrap_or(""));
    eprint!("{}", calls[at]["stderr"].as_str().unwrap_or(""));
    let _ = std::io::stdout().flush();
    exit(
        calls[at]["exit"]
            .as_i64()
            .and_then(|code| i32::try_from(code).ok())
            .unwrap_or(0),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_entry_that_begins_the_arguments_and_is_not_used_up_answers() {
        let calls = [
            json!({ "match": ["pr", "checks"], "times": 1 }),
            json!({ "match": ["pr"] }),
        ];
        let args = |text: &str| text.split(' ').map(String::from).collect::<Vec<_>>();
        assert_eq!(answer(&calls, &[0, 0], &args("pr checks 34")), Some(0));
        assert_eq!(answer(&calls, &[1, 0], &args("pr checks 34")), Some(1));
        assert_eq!(answer(&calls, &[1, 9], &args("pr view x")), Some(1));
        assert_eq!(answer(&calls, &[0, 0], &args("run list")), None);
    }
}
