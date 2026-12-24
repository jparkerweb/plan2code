//! What an agent shows in its hidden terminal. Every byte goes to the run's
//! `screens/<step>.raw`, the last part stays in memory for the window, and a
//! plain-text tail (escape codes and spaces removed) is kept for matching:
//! a terminal program draws its words with cursor moves between them, so the
//! spaces cannot be trusted. The screen also answers what a terminal would:
//! the cursor position query (Windows holds all output until it is answered)
//! and, once per start, the agent's trust question when its entry says how.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{DateTime, Local};

use crate::agent_entry::Trust;

/// Sends bytes to the agent, as if typed.
pub type Reply = Arc<dyn Fn(&[u8]) + Send + Sync>;

/// The most kept for the window: about a screen redraw, never the whole run.
const RECENT_LIMIT: usize = 256 * 1024;
/// The plain tails are cut back to `TAIL_KEEP` characters once over `TAIL_LIMIT`.
const TAIL_LIMIT: usize = 16_000;
const TAIL_KEEP: usize = 8_000;
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
const CURSOR_ANSWER: &[u8] = b"\x1b[1;1R";
/// The pause before the first key of a trust answer, and between keys.
const TRUST_FIRST_PAUSE: Duration = Duration::from_millis(800);
const TRUST_KEY_PAUSE: Duration = Duration::from_millis(400);

/// The bytes a key name stands for: `enter`, `down`, `up`, `left`, `right`,
/// `tab`, `esc`, `space`, or any single character as itself.
pub fn key_bytes(name: &str) -> Option<Vec<u8>> {
    let bytes: &[u8] = match name.to_ascii_lowercase().as_str() {
        "enter" | "return" => b"\r",
        "down" => b"\x1b[B",
        "up" => b"\x1b[A",
        "right" => b"\x1b[C",
        "left" => b"\x1b[D",
        "tab" => b"\t",
        "esc" | "escape" => b"\x1b",
        "space" => b" ",
        _ if name.chars().count() == 1 => return Some(name.as_bytes().to_vec()),
        _ => return None,
    };
    Some(bytes.to_vec())
}

/// A text as the plain tail holds it, for comparing: no spaces, lower case,
/// curly quotes made straight.
pub fn match_form(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' | '\u{02bc}' => '\'',
            '\u{201c}' | '\u{201d}' => '"',
            other => other,
        })
        .flat_map(char::to_lowercase)
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Escape {
    None,
    /// After ESC.
    Start,
    /// Inside `ESC [ ...` up to its final byte.
    Csi,
    /// Inside `ESC ] ...` (and the `ESC P`, `ESC X`, `ESC ^` and `ESC _`
    /// strings) up to BEL or `ESC \`.
    Osc,
    OscEsc,
    /// After `ESC` and an intermediate byte (`ESC ( B` and the like): the
    /// next byte ends it.
    Intermediate,
}

/// Strips escape codes from text that arrives in pieces.
struct Stripper {
    state: Escape,
    /// The parameter bytes of the CSI being read, for its final byte.
    csi: String,
}

impl Stripper {
    fn new() -> Stripper {
        Stripper {
            state: Escape::None,
            csi: String::new(),
        }
    }

    /// Feed one character: `Some(c)` is text, `Some(' ')` also stands for a
    /// cursor move that leaves a gap on screen.
    fn push(&mut self, c: char) -> Option<char> {
        match self.state {
            Escape::None => {
                if c == '\u{1b}' {
                    self.state = Escape::Start;
                    None
                } else {
                    Some(c)
                }
            }
            Escape::Start => {
                self.state = match c {
                    '[' => {
                        self.csi.clear();
                        Escape::Csi
                    }
                    ']' | 'P' | 'X' | '^' | '_' => Escape::Osc,
                    '\u{20}'..='\u{2f}' => Escape::Intermediate,
                    _ => Escape::None,
                };
                None
            }
            Escape::Intermediate => {
                // More intermediate bytes may follow before the final one.
                if !('\u{20}'..='\u{2f}').contains(&c) {
                    self.state = Escape::None;
                }
                None
            }
            Escape::Csi => {
                if ('@'..='~').contains(&c) {
                    self.state = Escape::None;
                    // Moves that leave a gap between words on screen.
                    return matches!(c, 'C' | 'G' | 'H' | 'f' | 'B' | 'E' | 'J' | 'K' | 'd')
                        .then_some(' ');
                }
                self.csi.push(c);
                None
            }
            Escape::Osc => {
                if c == '\u{7}' {
                    self.state = Escape::None;
                } else if c == '\u{1b}' {
                    self.state = Escape::OscEsc;
                }
                None
            }
            Escape::OscEsc => {
                self.state = if c == '\\' { Escape::None } else { Escape::Osc };
                None
            }
        }
    }
}

/// Cut `text` back to its last `keep` characters once it passes `limit` bytes.
fn bound(text: &mut String, limit: usize, keep: usize) {
    if text.len() <= limit {
        return;
    }
    let cut = text
        .char_indices()
        .map(|(i, _)| i)
        .find(|i| *i >= text.len() - keep)
        .unwrap_or(0);
    text.drain(..cut);
}

struct Inner {
    raw: Option<File>,
    recent: Vec<u8>,
    /// Escape codes and spaces removed, in `match_form`.
    plain: String,
    /// Escape codes removed, gaps as one space, line ends kept: for reading
    /// a time out of a message.
    spaced: String,
    stripper: Stripper,
    /// Bytes of a character split across two pieces of output.
    utf8_carry: Vec<u8>,
    /// The last bytes of the previous piece, for a query split across two.
    query_carry: Vec<u8>,
    last_output: Instant,
    /// The clock time of the last output, which waking up does not change.
    last_shown: DateTime<Local>,
    trust_answered: bool,
}

pub struct Screen {
    inner: Mutex<Inner>,
    reply: Reply,
    /// The trust question's texts in `match_form`, and the bytes that answer it.
    trust: Option<(Vec<String>, Vec<Vec<u8>>)>,
}

fn lock(inner: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Screen {
    /// A screen saving to `raw` (when given), answering through `reply`, and
    /// answering the trust question when `trust` says what it looks like and
    /// which keys answer it.
    pub fn new(raw: Option<PathBuf>, trust: Option<&Trust>, reply: Reply) -> Arc<Screen> {
        let raw = raw.and_then(|path| {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            OpenOptions::new().create(true).append(true).open(path).ok()
        });
        let trust = trust.and_then(|trust| {
            let sees: Vec<String> = trust.sees.as_ref()?.iter().map(|s| match_form(s)).collect();
            let keys: Option<Vec<Vec<u8>>> =
                trust.keys.as_ref()?.iter().map(|k| key_bytes(k)).collect();
            let keys = keys?;
            (!sees.is_empty() && !keys.is_empty()).then_some((sees, keys))
        });
        Arc::new(Screen {
            inner: Mutex::new(Inner {
                raw,
                recent: Vec::new(),
                plain: String::new(),
                spaced: String::new(),
                stripper: Stripper::new(),
                utf8_carry: Vec::new(),
                query_carry: Vec::new(),
                last_output: Instant::now(),
                last_shown: Local::now(),
                trust_answered: false,
            }),
            reply,
            trust,
        })
    }

    /// A fresh agent starts on this screen: the trust question may be
    /// answered once more, and the quiet clock starts again.
    pub fn new_start(&self) {
        let mut inner = lock(&self.inner);
        inner.trust_answered = false;
        inner.last_output = Instant::now();
        inner.last_shown = Local::now();
        inner.plain.clear();
        inner.spaced.clear();
    }

    /// One piece of the agent's output.
    pub fn feed(&self, bytes: &[u8]) {
        let answers;
        let mut trust_now = false;
        {
            let mut inner = lock(&self.inner);
            inner.last_output = Instant::now();
            inner.last_shown = Local::now();
            if let Some(raw) = inner.raw.as_mut() {
                let _ = raw.write_all(bytes);
            }
            inner.recent.extend_from_slice(bytes);
            if inner.recent.len() > RECENT_LIMIT {
                let excess = inner.recent.len() - RECENT_LIMIT;
                inner.recent.drain(..excess);
            }

            let mut joined = std::mem::take(&mut inner.query_carry);
            joined.extend_from_slice(bytes);
            answers = joined
                .windows(CURSOR_QUERY.len())
                .filter(|w| *w == CURSOR_QUERY)
                .count();
            let keep = joined.len().min(CURSOR_QUERY.len() - 1);
            inner.query_carry = joined[joined.len() - keep..].to_vec();

            let mut text_bytes = std::mem::take(&mut inner.utf8_carry);
            text_bytes.extend_from_slice(bytes);
            let text = decode(&mut text_bytes);
            inner.utf8_carry = text_bytes;
            for c in text.chars() {
                let Some(shown) = inner.stripper.push(c) else {
                    continue;
                };
                if !shown.is_whitespace() {
                    let form = match_form(&shown.to_string());
                    inner.plain.push_str(&form);
                }
                let spaced = &mut inner.spaced;
                if shown == '\r' || shown == '\n' {
                    if !spaced.ends_with('\n') {
                        spaced.push('\n');
                    }
                } else if shown.is_whitespace() {
                    if !spaced.is_empty() && !spaced.ends_with([' ', '\n']) {
                        spaced.push(' ');
                    }
                } else {
                    spaced.push(shown);
                }
            }
            bound(&mut inner.plain, TAIL_LIMIT, TAIL_KEEP);
            bound(&mut inner.spaced, TAIL_LIMIT, TAIL_KEEP);

            if let Some((sees, _)) = &self.trust {
                if !inner.trust_answered && sees.iter().all(|s| inner.plain.contains(s.as_str())) {
                    inner.trust_answered = true;
                    trust_now = true;
                }
            }
        }
        for _ in 0..answers {
            (self.reply)(CURSOR_ANSWER);
        }
        if trust_now {
            if let Some((_, keys)) = &self.trust {
                let keys = keys.clone();
                let reply = Arc::clone(&self.reply);
                thread::spawn(move || {
                    thread::sleep(TRUST_FIRST_PAUSE);
                    for (at, key) in keys.iter().enumerate() {
                        if at > 0 {
                            thread::sleep(TRUST_KEY_PAUSE);
                        }
                        reply(key);
                    }
                });
            }
        }
    }

    /// The last part of the output, as it arrived, for the window.
    pub fn recent(&self) -> Vec<u8> {
        lock(&self.inner).recent.clone()
    }

    /// The plain tail: no escape codes, no spaces, in `match_form`.
    pub fn plain_tail(&self) -> String {
        lock(&self.inner).plain.clone()
    }

    /// The tail with escape codes removed and gaps kept as single spaces.
    pub fn spaced_tail(&self) -> String {
        lock(&self.inner).spaced.clone()
    }

    /// The computer woke from sleep: the quiet clock starts again.
    pub fn woke(&self) {
        lock(&self.inner).last_output = Instant::now();
    }

    /// How long since the agent last showed anything.
    pub fn quiet_for(&self) -> Duration {
        lock(&self.inner).last_output.elapsed()
    }

    /// When the agent last showed anything. A limit's end is worked out from
    /// then: read minutes or a night later, "resets 3:45pm" could be past
    /// already and would be taken for tomorrow.
    pub fn shown_at(&self) -> DateTime<Local> {
        lock(&self.inner).last_shown
    }

    /// Whether the trust question was answered since the last start.
    pub fn trust_answered(&self) -> bool {
        lock(&self.inner).trust_answered
    }
}

/// The text in `bytes`, leaving in `bytes` only a character cut off at the end.
fn decode(bytes: &mut Vec<u8>) -> String {
    let mut out = String::new();
    let mut rest: &[u8] = bytes;
    loop {
        match std::str::from_utf8(rest) {
            Ok(text) => {
                out.push_str(text);
                rest = &[];
                break;
            }
            Err(error) => {
                let (good, after) = rest.split_at(error.valid_up_to());
                out.push_str(std::str::from_utf8(good).unwrap_or_default());
                match error.error_len() {
                    Some(bad) => {
                        out.push('\u{fffd}');
                        rest = &after[bad..];
                    }
                    None => {
                        rest = after;
                        break;
                    }
                }
            }
        }
    }
    *bytes = rest.to_vec();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    fn screen(trust: Option<Trust>) -> (Arc<Screen>, Receiver<Vec<u8>>) {
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let reply: Reply = Arc::new(move |bytes: &[u8]| {
            let _ = tx.lock().unwrap().send(bytes.to_vec());
        });
        (Screen::new(None, trust.as_ref(), reply), rx)
    }

    #[test]
    fn answers_every_cursor_query_even_split_in_two() {
        let (screen, rx) = screen(None);
        screen.feed(b"hello\x1b[6n world \x1b[");
        screen.feed(b"6n");
        let answers: Vec<_> = rx.try_iter().collect();
        assert_eq!(
            answers,
            vec![CURSOR_ANSWER.to_vec(), CURSOR_ANSWER.to_vec()]
        );
    }

    #[test]
    fn the_plain_tail_drops_codes_and_spaces() {
        let (screen, _) = screen(None);
        screen.feed(b"\x1b[1mYou\xe2\x80\x99ve\x1b[1Chit your\x1b]0;title\x07 session ");
        screen.feed(b"limit \xc2\xb7 resets 3:45pm\r\n");
        assert_eq!(
            screen.plain_tail(),
            "you'vehityoursessionlimit\u{b7}resets3:45pm"
        );
        assert_eq!(
            screen.spaced_tail(),
            "You\u{2019}ve hit your session limit \u{b7} resets 3:45pm\n"
        );
    }

    #[test]
    fn charset_and_string_escapes_leave_nothing_behind() {
        let (screen, _) = screen(None);
        // `tput sgr0` ends with `ESC ( B`; DCS and APC strings end with `ESC \`.
        screen.feed(b"hit\x1b(B your\x1bPq#0;1\x1b\\ limit\x1b_note\x07 now\x1b#8.");
        assert_eq!(screen.plain_tail(), "hityourlimitnow.");
    }

    #[test]
    fn a_character_split_across_pieces_survives() {
        let (screen, _) = screen(None);
        screen.feed(b"a\xe2\x80");
        screen.feed(b"\x99b");
        assert_eq!(screen.plain_tail(), "a'b");
    }

    #[test]
    fn keeps_a_bounded_tail() {
        let (screen, _) = screen(None);
        for _ in 0..40 {
            screen.feed(&[b'x'; 1000]);
        }
        assert!(screen.plain_tail().len() <= TAIL_LIMIT);
        assert!(screen.recent().len() <= RECENT_LIMIT);
    }

    #[test]
    fn answers_the_trust_question_once_per_start() {
        let trust = Trust {
            skip_args: None,
            sees: Some(vec![
                "Yes, I trust this folder".into(),
                "Enter to confirm".into(),
            ]),
            keys: Some(vec!["down".into(), "enter".into()]),
        };
        let (screen, rx) = screen(Some(trust));
        screen.feed(b"1. No, exit\r\n2. Yes,\x1b[1CI trust this folder\r\n");
        assert!(!screen.trust_answered());
        screen.feed(b"Enter to confirm");
        assert!(screen.trust_answered());
        let first = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let second = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((first, second), (b"\x1b[B".to_vec(), b"\r".to_vec()));
        // Seen again in the same start: not answered twice.
        screen.feed(b"Yes, I trust this folder Enter to confirm");
        assert!(rx.recv_timeout(Duration::from_millis(1500)).is_err());
        screen.new_start();
        screen.feed(b"Yes, I trust this folder Enter to confirm");
        assert!(rx.recv_timeout(Duration::from_secs(5)).is_ok());
    }

    #[test]
    fn a_trust_part_without_keys_or_with_an_unknown_key_answers_nothing() {
        for keys in [None, Some(vec!["warp".to_string()])] {
            let trust = Trust {
                skip_args: None,
                sees: Some(vec!["trust".into()]),
                keys,
            };
            let (screen, _) = screen(Some(trust));
            screen.feed(b"trust");
            assert!(!screen.trust_answered());
        }
    }

    #[test]
    fn saves_every_byte_to_the_raw_file() {
        let dir = std::env::temp_dir().join(format!("xsi-screen-{}", std::process::id()));
        let file = dir.join("screens").join("build.raw");
        let reply: Reply = Arc::new(|_: &[u8]| {});
        let screen = Screen::new(Some(file.clone()), None, reply);
        screen.feed(b"\x1b[31mred\x1b[0m");
        screen.feed(b" done");
        assert_eq!(std::fs::read(&file).unwrap(), b"\x1b[31mred\x1b[0m done");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn key_names() {
        assert_eq!(key_bytes("Enter"), Some(b"\r".to_vec()));
        assert_eq!(key_bytes("y"), Some(b"y".to_vec()));
        assert_eq!(key_bytes("nope"), None);
    }
}
