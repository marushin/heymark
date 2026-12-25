//! Reading and writing documents without losing anyone's changes.

use super::history::{self, Snapshot};
use super::text;
use serde::{Deserialize, Serialize};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const TMP_SUFFIX: &str = ".heymark-tmp";

#[derive(Debug, Clone, Serialize)]
pub struct Document {
    pub content: String,
    pub encoding: String,
    pub crlf: bool,
    pub version: String,
}

impl Document {
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, String> {
        let d = text::decode(bytes)?;
        Ok(Document {
            content: d.text,
            encoding: d.encoding.to_string(),
            crlf: d.crlf,
            version: text::version_of(bytes),
        })
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WriteOptions {
    /// Version the caller last read. If the file on disk differs, nothing is written.
    /// `None` skips the check (new file, Save As, or an overwrite the user confirmed).
    pub expected: Option<String>,
    pub encoding: Option<String>,
    pub crlf: bool,
    /// Keep a copy of the replaced content even if one was taken moments ago.
    pub always_snapshot: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum WriteOutcome {
    Saved {
        version: String,
    },
    /// The file changed on disk since `expected` was read.
    Conflict,
    /// The file was deleted or moved since `expected` was read.
    Missing,
    /// The text has characters the file's encoding cannot represent.
    Unencodable,
}

pub fn read(path: &Path) -> Result<Document, String> {
    let bytes = std::fs::read(path).map_err(|e| describe(&e))?;
    Document::from_bytes(&bytes)
}

pub fn write(
    path: &Path,
    content: &str,
    options: &WriteOptions,
    history_root: Option<&Path>,
) -> Result<WriteOutcome, String> {
    let encoding = options.encoding.as_deref().unwrap_or(text::UTF8);
    let Some(bytes) = text::encode(content, encoding, options.crlf) else {
        return Ok(WriteOutcome::Unencodable);
    };

    let on_disk = match std::fs::read(path) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(describe(&e)),
    };
    if let Some(expected) = &options.expected {
        match &on_disk {
            None => return Ok(WriteOutcome::Missing),
            Some(b) if text::version_of(b) != *expected => {
                // Someone else already wrote exactly this text: nothing is in conflict.
                if *b != bytes {
                    return Ok(WriteOutcome::Conflict);
                }
            }
            Some(_) => {}
        }
    }

    let version = text::version_of(&bytes);
    match &on_disk {
        // Rewriting identical bytes would only trigger sync clients and watchers.
        Some(b) if *b == bytes => return Ok(WriteOutcome::Saved { version }),
        Some(b) => {
            if let Some(root) = history_root {
                let kind = if options.always_snapshot {
                    Snapshot::Always
                } else {
                    Snapshot::Throttled
                };
                // A full disk in the history folder must not block saving the document.
                if let Err(e) = history::add(root, path, b, kind) {
                    eprintln!("history snapshot failed: {e}");
                }
            }
        }
        None => {}
    }

    write_atomic(path, &bytes).map_err(|e| describe(&e))?;
    Ok(WriteOutcome::Saved { version })
}

/// Another process has the file open without delete sharing (viewer, antivirus, sync client).
/// Windows reports this as access denied (5) or a sharing violation (32).
fn is_file_busy(e: &std::io::Error) -> bool {
    e.kind() == ErrorKind::PermissionDenied || e.raw_os_error() == Some(32)
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempts = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(e) if is_file_busy(&e) && attempts < 5 => {
                attempts += 1;
                std::thread::sleep(Duration::from_millis(20));
            }
            result => return result,
        }
    }
}

/// Write via a temporary file in the same folder and rename it over the target, so a crash,
/// full disk or sync conflict mid-write cannot leave the original empty or truncated.
/// If the target stays busy, fall back to writing in place: not atomic, but a failed save is worse.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let target: PathBuf = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let invalid = || std::io::Error::new(ErrorKind::InvalidInput, "invalid path");
    let dir = target.parent().ok_or_else(invalid)?;
    let name = target.file_name().ok_or_else(invalid)?.to_string_lossy();
    let tmp = dir.join(format!(".{name}{TMP_SUFFIX}"));

    let write_to = |p: &Path| -> std::io::Result<()> {
        let mut f = std::fs::File::create(p)?;
        f.write_all(bytes)?;
        f.sync_all()
    };
    let result = write_to(&tmp).and_then(|()| {
        if let Ok(meta) = std::fs::metadata(&target) {
            std::fs::set_permissions(&tmp, meta.permissions())?;
        }
        match rename_with_retry(&tmp, &target) {
            Err(e) if is_file_busy(&e) && target.exists() => {
                write_to(&target)?;
                let _ = std::fs::remove_file(&tmp);
                Ok(())
            }
            result => result,
        }
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

pub fn describe(e: &std::io::Error) -> String {
    match e.kind() {
        ErrorKind::NotFound => format!("파일이나 폴더를 찾을 수 없습니다. ({e})"),
        ErrorKind::PermissionDenied => {
            format!("접근 권한이 없거나 다른 프로그램이 사용 중입니다. ({e})")
        }
        ErrorKind::AlreadyExists => format!("같은 이름이 이미 있습니다. ({e})"),
        _ => e.to_string(),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A fresh folder per test, removed on drop.
    pub struct TempDir(pub PathBuf);
    impl TempDir {
        pub fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("heymark-test-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        pub fn file(&self, name: &str, content: &str) -> PathBuf {
            let p = self.0.join(name);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, content).unwrap();
            p
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn expecting(version: &str) -> WriteOptions {
        WriteOptions {
            expected: Some(version.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn saves_when_the_file_is_unchanged() {
        let dir = TempDir::new("save");
        let p = dir.file("a.md", "one");
        let doc = read(&p).unwrap();
        let out = write(&p, "two", &expecting(&doc.version), None).unwrap();
        assert_eq!(
            out,
            WriteOutcome::Saved {
                version: read(&p).unwrap().version
            }
        );
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        assert_eq!(
            std::fs::read_dir(&dir.0).unwrap().count(),
            1,
            "no temp file left"
        );
    }

    #[test]
    fn never_overwrites_an_external_change() {
        let dir = TempDir::new("conflict");
        let p = dir.file("a.md", "one");
        let doc = read(&p).unwrap();
        std::fs::write(&p, "from another machine").unwrap();
        assert_eq!(
            write(&p, "mine", &expecting(&doc.version), None).unwrap(),
            WriteOutcome::Conflict
        );
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "from another machine");

        // The same text written by both sides is not a conflict.
        let same = write(&p, "from another machine", &expecting(&doc.version), None).unwrap();
        assert!(matches!(same, WriteOutcome::Saved { .. }));

        std::fs::remove_file(&p).unwrap();
        assert_eq!(
            write(&p, "mine", &expecting(&doc.version), None).unwrap(),
            WriteOutcome::Missing
        );
        assert!(!p.exists());
    }

    #[test]
    fn keeps_encoding_and_line_endings() {
        let dir = TempDir::new("encoding");
        let p = dir.0.join("k.txt");
        std::fs::write(&p, b"\xC7\xD1\xB1\xDB\r\n").unwrap();
        let doc = read(&p).unwrap();
        assert_eq!(
            (doc.content.as_str(), doc.encoding.as_str(), doc.crlf),
            ("한글\n", "cp949", true)
        );
        let options = WriteOptions {
            encoding: Some(doc.encoding),
            crlf: doc.crlf,
            ..expecting(&doc.version)
        };
        write(&p, "한글\n한\n", &options, None).unwrap();
        assert_eq!(
            std::fs::read(&p).unwrap(),
            b"\xC7\xD1\xB1\xDB\r\n\xC7\xD1\r\n"
        );
        assert_eq!(
            write(
                &p,
                "😀",
                &WriteOptions {
                    expected: None,
                    ..options
                },
                None
            )
            .unwrap(),
            WriteOutcome::Unencodable
        );
        assert_eq!(
            std::fs::read(&p).unwrap(),
            b"\xC7\xD1\xB1\xDB\r\n\xC7\xD1\r\n"
        );
    }

    #[test]
    fn identical_content_does_not_touch_the_file() {
        let dir = TempDir::new("identical");
        let p = dir.file("a.md", "one");
        let before = std::fs::metadata(&p).unwrap().modified().unwrap();
        std::thread::sleep(Duration::from_millis(30));
        write(&p, "one", &WriteOptions::default(), None).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().modified().unwrap(), before);
    }

    #[test]
    fn replaced_content_goes_to_history() {
        let dir = TempDir::new("doc-history");
        let p = dir.file("a.md", "one");
        let root = dir.0.join("history");
        write(&p, "two", &WriteOptions::default(), Some(&root)).unwrap();
        let entries = history::list(&root, &p);
        assert_eq!(entries.len(), 1);
        assert_eq!(
            history::read(&root, &p, &entries[0].id).unwrap().content,
            "one"
        );
    }
}
