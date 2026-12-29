//! Keeping XSI and the skills on one version (Phase 14): no run starts while
//! they differ, a newer release is looked for once a day, and Update hands the
//! work to the same update `plan2code update` does, in a helper process that
//! outlives XSI (the installer quits XSI through the door, swaps it and starts
//! it again).

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use chrono::{DateTime, Duration as Span, Utc};
use plan2code_app_lib::versions::{self, ReleaseCheck};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::settings::AppSettings;
use crate::store::{read_json, write_json, Stored};

/// XSI's own version.
pub const XSI_VERSION: &str = env!("CARGO_PKG_VERSION");
/// How often a newer release is looked for.
pub const CHECK_EVERY_HOURS: i64 = 24;

/* ------------------------------------------------------------- the rule */

/// XSI and the installed skills on different versions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mismatch {
    pub xsi: String,
    pub skills: String,
}

impl Mismatch {
    /// The line on top of the window, with what to press.
    pub fn line(&self) -> String {
        let line = format!(
            "XSI is on {} and the skills on {}. Press Update to bring them level; no runs start until then.",
            self.xsi, self.skills
        );
        if self.skills_ahead() {
            // An Update that changes nothing would otherwise leave this line with no reason.
            format!(
                "{line} If Update changes nothing, XSI's build for {} is not out yet: see update.log in XSI's folder.",
                self.skills
            )
        } else {
            line
        }
    }

    /// Whether the skills are on a later version than XSI, number by number.
    fn skills_ahead(&self) -> bool {
        fn numbers(version: &str) -> Vec<u64> {
            version
                .split('.')
                .map(|part| part.parse().unwrap_or(0))
                .collect()
        }
        numbers(&self.skills) > numbers(&self.xsi)
    }
}

/// When XSI's version and the skills' differ. An unreadable skills version
/// is no mismatch, the rule of the app's `versions::status`.
pub fn mismatch(xsi: &str, skills: Option<&str>) -> Option<Mismatch> {
    let status = versions::status(xsi, skills.map(str::to_string));
    status.mismatch.then(|| Mismatch {
        xsi: xsi.to_string(),
        skills: status.skills.unwrap_or_default(),
    })
}

/// `X.Y.Z` as three numbers; anything else is none.
fn parse(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.trim().split('.');
    let triple = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(triple)
}

/// `latest` when it is a newer plain version than `own`.
pub fn newer(own: &str, latest: Option<&str>) -> Option<String> {
    let latest = latest?;
    (parse(latest)? > parse(own)?).then(|| latest.trim().to_string())
}

/// The line on top of the window when a newer release is out.
pub fn release_line(own: &str, latest: &str) -> String {
    format!(
        "Plan2Code {latest} is out (XSI is on {own}). Press Update to update all of Plan2Code; runs go on with this version until then."
    )
}

/// What the window shows on top about versions: the mismatch first, since
/// it holds every run back. `None` when all is level and current.
pub fn view(mismatch: Option<&Mismatch>, latest: Option<&str>, problem: Option<&str>) -> Value {
    let (kind, line) = match (mismatch, latest) {
        (Some(m), _) => (Some("mismatch"), Some(m.line())),
        (None, Some(latest)) => (Some("release"), Some(release_line(XSI_VERSION, latest))),
        (None, None) => (None, None),
    };
    json!({
        "kind": kind,
        "line": line,
        "updating": updating(),
        "problem": problem,
    })
}

/// The tray icon's mark: its tooltip and a menu line. `None` with nothing to
/// update.
pub fn tray_mark(mismatch: bool, latest: Option<&str>) -> Option<(String, String)> {
    if mismatch {
        return Some((
            "XSI: update needed".into(),
            "XSI and the skills differ: open XSI to update".into(),
        ));
    }
    latest.map(|latest| {
        (
            "XSI: update available".into(),
            format!("Plan2Code {latest} is out: open XSI to update"),
        )
    })
}

/* ------------------------------------------------ the check once a day */

/// `update.json` in XSI's folder: when a release was last looked for and the
/// newest one seen then.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReleaseSeen {
    pub checked: Option<DateTime<Utc>>,
    pub latest: Option<String>,
}

impl Stored for ReleaseSeen {
    const SCHEMA: u32 = 1;
}

pub fn release_file(home: &Path) -> PathBuf {
    home.join("update.json")
}

/// Whether a release is looked for now: never looked, a day since, or a last
/// look in the future (the clock was set back).
pub fn check_due(checked: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    checked.is_none_or(|at| at > now || now - at >= Span::hours(CHECK_EVERY_HOURS))
}

/// The newer release the last look saw, if it is still newer than `own`.
pub fn seen_release(home: &Path, own: &str) -> Option<String> {
    let seen: ReleaseSeen = read_json(&release_file(home)).ok().flatten()?;
    newer(own, seen.latest.as_deref())
}

/// Look for a newer release with `check` when one is due, and keep what it
/// found. A check that could not run is not kept, so the next look tries
/// again. The newer release, if one is out.
pub fn look_for_release(
    home: &Path,
    own: &str,
    now: DateTime<Utc>,
    check: impl FnOnce(&str) -> ReleaseCheck,
) -> Result<Option<String>, String> {
    let file = release_file(home);
    let seen: ReleaseSeen = read_json(&file)
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    if !check_due(seen.checked, now) {
        return Ok(newer(own, seen.latest.as_deref()));
    }
    let found = check(own);
    if let Some(problem) = found.problem {
        return Err(problem);
    }
    let seen = ReleaseSeen {
        checked: Some(now),
        latest: found.latest,
    };
    write_json(&file, &seen).map_err(|e| e.to_string())?;
    Ok(newer(own, seen.latest.as_deref()))
}

/* ------------------------------------------------ the first start after */

/// Whether this start is the first of a new version, and so the sign-in
/// entry (which names the program) is made again when it was on.
pub fn renew_sign_in(app: &AppSettings, own: &str) -> bool {
    app.start_at_sign_in && app.last_started_version.as_deref() != Some(own)
}

/* ------------------------------------------------------------ Update */

/// When the update may quit XSI, as `--xsi` says it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum When {
    /// After the run going; no new turns start.
    After,
    /// Now: the run is cut off and carries on later.
    Now,
}

impl When {
    pub fn of(word: &str) -> Option<When> {
        match word {
            "after" => Some(When::After),
            "now" => Some(When::Now),
            _ => None,
        }
    }

    pub fn word(self) -> &'static str {
        match self {
            When::After => "after",
            When::Now => "now",
        }
    }
}

/// When the update goes: with no run going at once; with one, as the person
/// answered, and `None` while they have not.
pub fn when_for(answer: Option<When>, run_going: bool) -> Option<When> {
    if run_going {
        answer
    } else {
        Some(When::Now)
    }
}

/// `~/.plan2code/bin`, or `PLAN2CODE_LAUNCHER_DIR` when it is set: the
/// app's `versions` rule.
pub fn launcher_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("PLAN2CODE_LAUNCHER_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    Some(std::env::home_dir()?.join(".plan2code").join("bin"))
}

/// The helper's arguments after `node`: the launcher's own update.
pub fn updater_args(launcher: &Path, when: When) -> Vec<std::ffi::OsString> {
    vec![
        launcher.join("plan2code.js").into_os_string(),
        "update".into(),
        "--xsi".into(),
        when.word().into(),
    ]
}

/// Whether a helper XSI started is still going.
static UPDATING: AtomicBool = AtomicBool::new(false);

fn last_problem() -> &'static Mutex<Option<String>> {
    static PROBLEM: Mutex<Option<String>> = Mutex::new(None);
    &PROBLEM
}

pub fn updating() -> bool {
    UPDATING.load(Ordering::SeqCst)
}

/// Why the last helper ended without updating, if it did.
pub fn problem() -> Option<String> {
    last_problem()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

/// Start the update in a helper process of its own that outlives XSI:
/// `node <launcher>/plan2code.js update --xsi <when>`, its output in
/// `update.log` in XSI's folder. `ended` is told when the helper ends while
/// XSI still runs (it failed, or it had nothing to quit).
pub fn start_updater(
    home: &Path,
    when: When,
    ended: impl FnOnce() + Send + 'static,
) -> Result<(), String> {
    if UPDATING.swap(true, Ordering::SeqCst) {
        return Err("An update is on its way already.".into());
    }
    let started = spawn_updater(home, when);
    match started {
        Ok(mut child) => {
            *last_problem().lock().unwrap_or_else(|p| p.into_inner()) = None;
            std::thread::spawn(move || {
                let status = child.wait();
                if !status.as_ref().is_ok_and(|s| s.success()) {
                    *last_problem().lock().unwrap_or_else(|p| p.into_inner()) = Some(
                        "The update did not finish. What it said is in update.log in XSI's folder."
                            .into(),
                    );
                }
                UPDATING.store(false, Ordering::SeqCst);
                ended();
            });
            Ok(())
        }
        Err(why) => {
            UPDATING.store(false, Ordering::SeqCst);
            Err(why)
        }
    }
}

fn spawn_updater(home: &Path, when: When) -> Result<std::process::Child, String> {
    let launcher = launcher_dir().ok_or("Your home folder is not known.")?;
    let script = launcher.join("plan2code.js");
    if !script.is_file() {
        return Err(format!(
            "The plan2code command is not installed ({} is missing), so Update cannot run.",
            script.display()
        ));
    }
    let _ = std::fs::create_dir_all(home);
    let log = std::fs::File::create(home.join("update.log"))
        .map_err(|e| format!("update.log could not be written: {e}"))?;
    let log_err = log
        .try_clone()
        .map_err(|e| format!("update.log could not be written: {e}"))?;
    let mut command = Command::new("node");
    command
        .env("PATH", plan2code_app_lib::node_check::resolved_path())
        .args(updater_args(&launcher, when))
        .current_dir(&launcher)
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(log_err);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP: a hidden console of its
        // own, which the installer's own git and npx calls inherit, so none
        // of them opens a window; nothing ends it when XSI ends.
        command.creation_flags(0x0800_0000 | 0x0000_0200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // A session of its own, so XSI ending (and its group) ends nothing.
        // SAFETY: setsid is async-signal-safe and touches no memory.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    command.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Node.js was not found, so Update cannot run.".to_string()
        } else {
            format!("The update could not start: {e}")
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::temp_dir;

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text)
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn only_two_readable_versions_that_differ_hold_runs_back() {
        assert_eq!(mismatch("3.5.0", Some("3.5.0")), None);
        assert_eq!(mismatch("3.5.0", None), None);
        assert_eq!(mismatch("3.5.0", Some("not a version")), None);
        assert_eq!(mismatch("3.5.0", Some("3.5.0-beta.1")), None);
        let behind = mismatch("3.5.0", Some("3.4.4")).unwrap();
        assert_eq!(
            behind,
            Mismatch {
                xsi: "3.5.0".into(),
                skills: "3.4.4".into()
            }
        );
        assert_eq!(
            behind.line(),
            "XSI is on 3.5.0 and the skills on 3.4.4. Press Update to bring them level; no runs start until then."
        );
        // Skills ahead of XSI differ just the same, and the line says why Update may change nothing.
        let ahead = mismatch("3.4.4", Some("3.5.0")).unwrap();
        assert_eq!(
            ahead.line(),
            "XSI is on 3.4.4 and the skills on 3.5.0. Press Update to bring them level; no runs start until then. If Update changes nothing, XSI's build for 3.5.0 is not out yet: see update.log in XSI's folder."
        );
        assert!(mismatch("3.9.0", Some("3.10.0"))
            .unwrap()
            .line()
            .contains("update.log"));
        assert!(!ahead.line().contains('\u{2014}'));
        assert!(!behind.line().contains('\u{2014}'));
    }

    #[test]
    fn a_release_is_newer_only_when_its_number_is_higher() {
        assert_eq!(newer("3.4.4", Some("3.5.0")), Some("3.5.0".into()));
        assert_eq!(newer("3.4.4", Some("3.4.10")), Some("3.4.10".into()));
        assert_eq!(newer("3.5.0", Some("3.5.0")), None);
        assert_eq!(newer("3.5.0", Some("3.4.4")), None);
        assert_eq!(newer("3.5.0", None), None);
        assert_eq!(newer("3.5.0", Some("v4")), None);
        assert_eq!(newer("dev", Some("9.9.9")), None);
    }

    #[test]
    fn a_release_is_looked_for_once_a_day() {
        let now = at("2026-12-19T12:00:00Z");
        assert!(check_due(None, now));
        assert!(!check_due(Some(at("2026-12-19T00:00:01Z")), now));
        assert!(check_due(Some(at("2026-12-18T12:00:00Z")), now));
        // A clock set back looks again rather than waiting for the old time.
        assert!(check_due(Some(at("2026-12-25T00:00:00Z")), now));
    }

    #[test]
    fn the_last_look_is_kept_and_a_failed_one_is_not() {
        let home = temp_dir("release look");
        let now = at("2026-12-19T12:00:00Z");
        let found = |latest: Option<&str>| {
            let latest = latest.map(str::to_string);
            move |_: &str| ReleaseCheck {
                latest,
                problem: None,
            }
        };
        let failed = |_: &str| ReleaseCheck {
            latest: None,
            problem: Some("Could not check for updates: GitHub did not answer.".into()),
        };
        // A failed check keeps nothing, so the next look tries again.
        assert!(look_for_release(&home, "3.4.4", now, failed).is_err());
        assert!(!release_file(&home).exists());
        assert_eq!(
            look_for_release(&home, "3.4.4", now, found(Some("3.5.0"))),
            Ok(Some("3.5.0".into()))
        );
        assert_eq!(seen_release(&home, "3.4.4"), Some("3.5.0".into()));
        // Within the day nothing is asked: the kept answer stands.
        let later = now + Span::hours(3);
        let asked = |_: &str| -> ReleaseCheck { panic!("asked again within the day") };
        assert_eq!(
            look_for_release(&home, "3.4.4", later, asked),
            Ok(Some("3.5.0".into()))
        );
        // After the update the same file names no newer release.
        assert_eq!(seen_release(&home, "3.5.0"), None);
        let next_day = now + Span::hours(25);
        assert_eq!(
            look_for_release(&home, "3.5.0", next_day, found(None)),
            Ok(None)
        );
        let saved: ReleaseSeen = read_json(&release_file(&home)).unwrap().unwrap();
        assert_eq!(saved.checked, Some(next_day));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_window_and_the_icon_say_what_to_press() {
        let differ = mismatch("3.5.0", Some("3.4.4")).unwrap();
        let shown = view(Some(&differ), Some("3.6.0"), None);
        assert_eq!(shown["kind"], "mismatch");
        assert_eq!(shown["line"], differ.line());
        let shown = view(None, Some("3.6.0"), None);
        assert_eq!(shown["kind"], "release");
        assert!(shown["line"].as_str().unwrap().contains("Press Update"));
        assert_eq!(view(None, None, None)["line"], Value::Null);
        assert_eq!(tray_mark(false, None), None);
        assert_eq!(
            tray_mark(false, Some("3.6.0")).unwrap().0,
            "XSI: update available"
        );
        assert_eq!(tray_mark(true, None).unwrap().0, "XSI: update needed");
    }

    #[test]
    fn the_sign_in_entry_is_renewed_once_per_new_version_when_it_was_on() {
        let mut app = AppSettings {
            start_at_sign_in: true,
            last_started_version: Some("3.4.4".into()),
            ..AppSettings::default()
        };
        assert!(renew_sign_in(&app, "3.5.0"));
        app.last_started_version = Some("3.5.0".into());
        assert!(!renew_sign_in(&app, "3.5.0"));
        // A file from before the version was kept counts as another version.
        app.last_started_version = None;
        assert!(renew_sign_in(&app, "3.5.0"));
        app.start_at_sign_in = false;
        assert!(!renew_sign_in(&app, "3.6.0"));
    }

    #[test]
    fn update_asks_only_while_a_run_is_going() {
        assert_eq!(when_for(None, false), Some(When::Now));
        assert_eq!(when_for(Some(When::After), false), Some(When::Now));
        assert_eq!(when_for(None, true), None);
        assert_eq!(when_for(Some(When::After), true), Some(When::After));
        assert_eq!(when_for(Some(When::Now), true), Some(When::Now));
        assert_eq!(When::of("after"), Some(When::After));
        assert_eq!(When::of("now"), Some(When::Now));
        assert_eq!(When::of("later"), None);
        let args = updater_args(Path::new("/b"), When::After);
        assert_eq!(
            args[1..],
            ["update".into(), "--xsi".into(), "after".into()] as [std::ffi::OsString; 3]
        );
        assert_eq!(
            PathBuf::from(&args[0]),
            Path::new("/b").join("plan2code.js")
        );
    }
}
