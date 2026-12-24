//! XSI's JSON files under `~/.plan2code/xsi/`: safe writes, schema numbers, a
//! copy before an older form is changed, and nothing of the person's thrown
//! away. A file that does not read is moved aside and reported.

use std::fmt;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{Map, Value};

/// Names XSI's folder instead of `~/.plan2code/xsi/`. For tests only.
pub const HOME_VARIABLE: &str = "PLAN2CODE_XSI_HOME";

/// Windows refuses a rename or a read for a moment while another program (a
/// virus scanner, an indexer) holds the file.
const RETRIES: u32 = 5;
const RETRY_WAIT: Duration = Duration::from_millis(40);

/// Changes a file's data from one schema number to the next.
pub type Step = fn(&mut Value);

/// A kind of file XSI keeps. It must serialize to a JSON object.
pub trait Stored: Serialize + DeserializeOwned {
    /// The schema number this program writes.
    const SCHEMA: u32;
    /// `STEPS[0]` changes schema 1 to 2, and so on: `SCHEMA - 1` of them.
    const STEPS: &'static [Step] = &[];
}

#[derive(Debug)]
pub enum StoreError {
    /// The file did not read and is now at `kept`.
    Broken {
        file: PathBuf,
        kept: PathBuf,
        why: String,
    },
    /// The file did not read some time ago, and is still at `kept`.
    Lost {
        file: PathBuf,
        kept: PathBuf,
    },
    /// A newer XSI wrote the file, so it was left as it is.
    Newer {
        file: PathBuf,
        schema: u64,
    },
    Io {
        file: PathBuf,
        error: io::Error,
    },
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Broken { file, kept, why } => write!(
                f,
                "{} could not be read ({why}). It was kept as {}.",
                file.display(),
                kept.display()
            ),
            StoreError::Lost { file, kept } => {
                let name = file.file_name().unwrap_or_default().to_string_lossy();
                write!(
                    f,
                    "{} is damaged and was kept as {}. Repair that file and rename it back to {name}",
                    file.display(),
                    kept.display()
                )?;
                // Without its settings a project's copy would stay behind and
                // hold the XSI branch, so it must go with them.
                if name == "project.json" {
                    let project = file.parent().and_then(|p| p.file_name());
                    write!(
                        f,
                        ". XSI cannot run or remove the project until then. If it cannot be repaired, delete it together with the folder {} in XSI's copies folder, then add the project again: unfinished work in that folder is lost, and runs waiting for you leave XSI.",
                        project.unwrap_or_default().to_string_lossy()
                    )
                } else {
                    write!(f, ", or delete it to go on without it.")
                }
            }
            StoreError::Newer { file, schema } => write!(
                f,
                "{} was made by a newer XSI (schema {schema}), so nothing was changed.",
                file.display()
            ),
            StoreError::Io { file, error } => write!(f, "{}: {error}", file.display()),
        }
    }
}

impl std::error::Error for StoreError {}

/// `~/.plan2code/xsi/`, or the folder `PLAN2CODE_XSI_HOME` names.
pub fn xsi_home() -> Option<PathBuf> {
    match std::env::var_os(HOME_VARIABLE).filter(|v| !v.is_empty()) {
        Some(folder) => Some(PathBuf::from(folder)),
        None => Some(std::env::home_dir()?.join(".plan2code").join("xsi")),
    }
}

fn retried<T>(mut act: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut tries = 1;
    loop {
        match act() {
            Err(error) if tries < RETRIES && error.kind() == io::ErrorKind::PermissionDenied => {
                tries += 1;
                thread::sleep(RETRY_WAIT);
            }
            result => return result,
        }
    }
}

/// `<file name><suffix>` beside `file`, with a number when that is taken.
fn beside(file: &Path, suffix: &str) -> PathBuf {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let mut path = file.with_file_name(format!("{name}{suffix}"));
    let mut n = 1;
    while path.exists() {
        n += 1;
        path = file.with_file_name(format!("{name}{suffix}-{n}"));
    }
    path
}

/// Why a file's bytes did not become data.
enum Unread {
    Io(io::Error),
    Parse(String),
}

/// The file's JSON object and schema number.
type Loaded = (Map<String, Value>, u64);

/// `None` when there is no file. A file with no number counts as schema 1.
fn load(file: &Path) -> Result<Option<Loaded>, Unread> {
    let bytes = match retried(|| std::fs::read(file)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(Unread::Io(error)),
    };
    let mut object: Map<String, Value> =
        serde_json::from_slice(&bytes).map_err(|error| Unread::Parse(error.to_string()))?;
    let schema = match object.remove("schema") {
        None => 1,
        Some(number) => number
            .as_u64()
            .filter(|n| *n >= 1)
            .ok_or_else(|| Unread::Parse("its schema is not a number".to_string()))?,
    };
    Ok(Some((object, schema)))
}

fn keep_broken(file: &Path, why: String) -> StoreError {
    let kept = beside(
        file,
        &format!(".broken-{}", chrono::Local::now().format("%Y%m%d-%H%M%S")),
    );
    match retried(|| std::fs::rename(file, &kept)) {
        Ok(()) => StoreError::Broken {
            file: file.to_path_buf(),
            kept,
            why,
        },
        Err(error) => StoreError::Io {
            file: file.to_path_buf(),
            error,
        },
    }
}

/// Copy the file to `<name>.schema-<n>` unless that copy is already there.
fn keep_old(file: &Path, schema: u64) -> io::Result<()> {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let copy = file.with_file_name(format!("{name}.schema-{schema}"));
    if copy.exists() {
        return Ok(());
    }
    retried(|| std::fs::copy(file, &copy)).map(|_| ())
}

/// A file that was moved aside because it did not read, with none written in
/// its place since: an error for as long as that lasts, since only the first
/// reader was told. `Ok` when nothing is aside.
pub fn check_not_lost(file: &Path) -> Result<(), StoreError> {
    if file.exists() {
        return Ok(());
    }
    let start = format!(
        "{}.broken-",
        file.file_name().unwrap_or_default().to_string_lossy()
    );
    let kept = std::fs::read_dir(file.parent().unwrap_or(Path::new(".")))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(&start))
        .map(|entry| entry.path())
        .max();
    match kept {
        Some(kept) => Err(StoreError::Lost {
            file: file.to_path_buf(),
            kept,
        }),
        None => Ok(()),
    }
}

/// The file as a `T`, or `None` when there is none. An older file is copied to
/// `<name>.schema-<n>` and returned in today's form; the file itself changes at
/// the next write.
pub fn read_json<T: Stored>(file: &Path) -> Result<Option<T>, StoreError> {
    let (object, schema) = match load(file) {
        Ok(Some(found)) => found,
        Ok(None) => return Ok(None),
        Err(Unread::Io(error)) => {
            return Err(StoreError::Io {
                file: file.to_path_buf(),
                error,
            })
        }
        Err(Unread::Parse(why)) => return Err(keep_broken(file, why)),
    };
    let current = u64::from(T::SCHEMA);
    if schema > current {
        return Err(StoreError::Newer {
            file: file.to_path_buf(),
            schema,
        });
    }
    let mut data = Value::Object(object);
    if schema < current {
        keep_old(file, schema).map_err(|error| StoreError::Io {
            file: file.to_path_buf(),
            error,
        })?;
        for step in T::STEPS.iter().skip(schema as usize - 1) {
            step(&mut data);
        }
    }
    match serde_json::from_value(data) {
        Ok(value) => Ok(Some(value)),
        Err(error) => Err(keep_broken(file, error.to_string())),
    }
}

/// Write `value` to a temporary file beside `file`, flush it to disk, then
/// rename it over `file`. A newer file is left alone, an older one is copied
/// first and one that does not parse is moved aside (and reported).
pub fn write_json<T: Stored>(file: &Path, value: &T) -> Result<(), StoreError> {
    let io_error = |error| StoreError::Io {
        file: file.to_path_buf(),
        error,
    };
    match load(file) {
        Ok(Some((_, schema))) if schema > u64::from(T::SCHEMA) => {
            return Err(StoreError::Newer {
                file: file.to_path_buf(),
                schema,
            })
        }
        Ok(Some((_, schema))) if schema < u64::from(T::SCHEMA) => {
            keep_old(file, schema).map_err(io_error)?;
        }
        Ok(_) => {}
        Err(Unread::Io(error)) => return Err(io_error(error)),
        Err(Unread::Parse(why)) => return Err(keep_broken(file, why)),
    }

    let mut data = serde_json::to_value(value).map_err(|e| io_error(e.into()))?;
    let Some(object) = data.as_object_mut() else {
        return Err(io_error(io::Error::other("not a JSON object")));
    };
    object.insert("schema".to_string(), T::SCHEMA.into());
    let text = serde_json::to_string_pretty(&data).map_err(|e| io_error(e.into()))?;

    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(io_error)?;
    }
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let temp = beside(
        file,
        &format!(
            ".tmp-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ),
    );
    let written = std::fs::File::create(&temp)
        .and_then(|mut out| {
            out.write_all(text.as_bytes())?;
            out.sync_all()
        })
        .and_then(|()| retried(|| std::fs::rename(&temp, file)));
    if written.is_err() {
        // Our own half-made file, never the person's.
        let _ = std::fs::remove_file(&temp);
    }
    written.map_err(io_error)?;
    // The rename itself reaches the disk with the folder.
    #[cfg(unix)]
    if let Some(dir) = file.parent() {
        let _ = std::fs::File::open(dir).and_then(|dir| dir.sync_all());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde::Deserialize;
    use serde_json::json;

    pub(crate) fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("xsi-store-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    struct Old {
        count: u32,
    }
    impl Stored for Old {
        const SCHEMA: u32 = 1;
    }

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    struct New {
        total: u32,
        label: String,
    }
    fn rename_count(data: &mut Value) {
        let count = data["count"].take();
        data.as_object_mut().unwrap().remove("count");
        data["total"] = count;
    }
    fn add_label(data: &mut Value) {
        data["label"] = json!("added");
    }
    impl Stored for New {
        const SCHEMA: u32 = 3;
        const STEPS: &'static [Step] = &[rename_count, add_label];
    }

    #[test]
    fn a_missing_file_reads_as_none_and_a_write_comes_back() {
        let dir = temp_dir("round");
        let file = dir.join("deep").join("a.json");
        assert_eq!(read_json::<Old>(&file).unwrap(), None);
        write_json(&file, &Old { count: 3 }).unwrap();
        write_json(&file, &Old { count: 4 }).unwrap();
        assert_eq!(read_json::<Old>(&file).unwrap(), Some(Old { count: 4 }));
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["schema"],
            json!(1)
        );
        assert_eq!(names(&dir.join("deep")), ["a.json"]);
    }

    #[test]
    fn a_broken_file_is_kept_and_reported() {
        let dir = temp_dir("broken");
        let file = dir.join("a.json");
        for text in ["{\"count\": ", "[1]", "{\"count\": \"many\"}"] {
            std::fs::write(&file, text).unwrap();
            let Err(StoreError::Broken { kept, .. }) = read_json::<Old>(&file) else {
                panic!("not reported: {text}");
            };
            assert_eq!(std::fs::read_to_string(&kept).unwrap(), text);
            assert!(!file.exists());
        }
        assert_eq!(names(&dir).len(), 3, "each one is kept");
    }

    #[test]
    fn a_write_never_replaces_a_broken_file_silently() {
        let dir = temp_dir("broken-write");
        let file = dir.join("a.json");
        std::fs::write(&file, "half").unwrap();
        let Err(StoreError::Broken { kept, .. }) = write_json(&file, &Old { count: 1 }) else {
            panic!("not reported");
        };
        assert_eq!(std::fs::read_to_string(kept).unwrap(), "half");
        write_json(&file, &Old { count: 1 }).unwrap();
    }

    #[test]
    fn an_older_file_is_copied_and_then_changed() {
        let dir = temp_dir("older");
        let file = dir.join("a.json");
        let before = "{\"schema\":1,\"count\":7}";
        std::fs::write(&file, before).unwrap();
        let read = read_json::<New>(&file).unwrap().unwrap();
        assert_eq!(
            read,
            New {
                total: 7,
                label: "added".into()
            }
        );
        let copy = dir.join("a.json.schema-1");
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), before);
        write_json(&file, &read).unwrap();
        assert_eq!(read_json::<New>(&file).unwrap(), Some(read));
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), before);
    }

    #[test]
    fn a_newer_file_is_refused_and_left_alone() {
        let dir = temp_dir("newer");
        let file = dir.join("a.json");
        let before = "{\"schema\":2,\"count\":7}";
        std::fs::write(&file, before).unwrap();
        let error = read_json::<Old>(&file).unwrap_err();
        assert!(error.to_string().contains("made by a newer XSI"), "{error}");
        assert!(matches!(
            write_json(&file, &Old { count: 1 }),
            Err(StoreError::Newer { schema: 2, .. })
        ));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        assert_eq!(names(&dir), ["a.json"]);
    }
}
