//! Earlier versions of saved documents, kept in the app's data folder.
//!
//! `<root>/<hash of the document path>/path.txt` names the document, and each
//! `<unix milliseconds>.snap` next to it holds the bytes one save replaced.

use super::document::{describe, Document};
use super::text::{fnv1a, version_of};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Auto-save writes every second or so; one copy per interval is enough to go back to.
const MIN_INTERVAL_MS: u128 = 2 * 60 * 1000;
const MAX_PER_FILE: usize = 50;
const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Snapshot {
    Always,
    Throttled,
}

#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub id: String,
    /// Unix milliseconds.
    pub timestamp: u64,
    pub size: u64,
}

/// Same document, same key: Windows and macOS paths ignore case, and separators vary.
fn normalized(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").to_lowercase()
}

fn folder(root: &Path, path: &Path) -> PathBuf {
    root.join(format!("{:016x}", fnv1a(normalized(path).as_bytes())))
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default()
}

/// Newest first.
pub fn list(root: &Path, path: &Path) -> Vec<Entry> {
    let Ok(files) = std::fs::read_dir(folder(root, path)) else {
        return Vec::new();
    };
    let mut entries: Vec<Entry> = files
        .flatten()
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().to_string();
            let id = name.strip_suffix(".snap")?.to_string();
            Some(Entry {
                timestamp: id.parse().ok()?,
                size: f.metadata().ok()?.len(),
                id,
            })
        })
        .collect();
    entries.sort_by_key(|e| std::cmp::Reverse(e.timestamp));
    entries
}

pub fn read(root: &Path, path: &Path, id: &str) -> Result<Document, String> {
    // The id becomes a file name, so only the digits this module writes are accepted.
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("잘못된 이력 항목입니다.".to_string());
    }
    let bytes =
        std::fs::read(folder(root, path).join(format!("{id}.snap"))).map_err(|e| describe(&e))?;
    Document::from_bytes(&bytes)
}

pub fn add(root: &Path, path: &Path, bytes: &[u8], kind: Snapshot) -> std::io::Result<()> {
    if bytes.is_empty() || bytes.len() > MAX_FILE_BYTES {
        return Ok(());
    }
    let dir = folder(root, path);
    let entries = list(root, path);
    let now = now_ms();
    let mut stamp = now;
    if let Some(newest) = entries.first() {
        let newest_ms = u128::from(newest.timestamp);
        if kind == Snapshot::Throttled && now.saturating_sub(newest_ms) < MIN_INTERVAL_MS {
            return Ok(());
        }
        let same = std::fs::read(dir.join(format!("{}.snap", newest.id)))
            .map(|b| version_of(&b) == version_of(bytes))
            .unwrap_or(false);
        if same {
            return Ok(());
        }
        stamp = now.max(newest_ms + 1);
    }

    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join("path.txt"), path.to_string_lossy().as_bytes())?;
    std::fs::write(dir.join(format!("{stamp}.snap")), bytes)?;
    for old in entries.iter().skip(MAX_PER_FILE - 1) {
        let _ = std::fs::remove_file(dir.join(format!("{}.snap", old.id)));
    }
    Ok(())
}

/// Keep history attached to documents after `from` (a file or a folder) was renamed to `to`.
pub fn moved(root: &Path, from: &Path, to: &Path) {
    let Ok(folders) = std::fs::read_dir(root) else {
        return;
    };
    let from_key = normalized(from);
    for dir in folders.flatten().map(|d| d.path()) {
        let Ok(recorded) = std::fs::read_to_string(dir.join("path.txt")) else {
            continue;
        };
        let key = normalized(Path::new(&recorded));
        let is_inside = key
            .strip_prefix(&from_key)
            .is_some_and(|rest| rest.starts_with('/'));
        if key != from_key && !is_inside {
            continue;
        }
        // The recorded path has the same number of characters before the part that stays.
        let kept: String = recorded
            .chars()
            .skip(from.to_string_lossy().chars().count())
            .collect();
        let new_path = PathBuf::from(format!("{}{kept}", to.to_string_lossy()));
        let new_dir = folder(root, &new_path);
        if new_dir == dir {
            continue;
        }
        let _ = std::fs::create_dir_all(&new_dir);
        if let Ok(files) = std::fs::read_dir(&dir) {
            for f in files.flatten() {
                let _ = std::fs::rename(f.path(), new_dir.join(f.file_name()));
            }
        }
        let _ = std::fs::write(
            new_dir.join("path.txt"),
            new_path.to_string_lossy().as_bytes(),
        );
        let _ = std::fs::remove_dir(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::super::document::tests::TempDir;
    use super::*;

    #[test]
    fn throttles_automatic_snapshots_but_not_explicit_ones() {
        let dir = TempDir::new("hist-throttle");
        let doc = Path::new("C:/v/a.md");
        add(&dir.0, doc, b"1", Snapshot::Throttled).unwrap();
        add(&dir.0, doc, b"2", Snapshot::Throttled).unwrap();
        assert_eq!(list(&dir.0, doc).len(), 1);
        add(&dir.0, doc, b"3", Snapshot::Always).unwrap();
        add(&dir.0, doc, b"3", Snapshot::Always).unwrap(); // identical to the newest
        let entries = list(&dir.0, doc);
        assert_eq!(entries.len(), 2);
        assert_eq!(read(&dir.0, doc, &entries[0].id).unwrap().content, "3");
        assert_eq!(read(&dir.0, doc, &entries[1].id).unwrap().content, "1");
    }

    #[test]
    fn keeps_a_bounded_number_of_versions() {
        let dir = TempDir::new("hist-prune");
        let doc = Path::new("C:/v/a.md");
        for i in 0..MAX_PER_FILE + 5 {
            add(&dir.0, doc, format!("v{i}").as_bytes(), Snapshot::Always).unwrap();
        }
        let entries = list(&dir.0, doc);
        assert_eq!(entries.len(), MAX_PER_FILE);
        let newest = read(&dir.0, doc, &entries[0].id).unwrap().content;
        assert_eq!(newest, format!("v{}", MAX_PER_FILE + 4));
    }

    #[test]
    fn follows_renamed_files_and_folders() {
        let dir = TempDir::new("hist-move");
        add(
            &dir.0,
            Path::new("C:\\v\\old\\a.md"),
            b"a",
            Snapshot::Always,
        )
        .unwrap();
        add(&dir.0, Path::new("C:\\v\\older.md"), b"b", Snapshot::Always).unwrap();
        moved(&dir.0, Path::new("C:\\v\\old"), Path::new("C:\\v\\새 폴더"));
        assert_eq!(list(&dir.0, Path::new("C:\\v\\새 폴더\\a.md")).len(), 1);
        assert_eq!(list(&dir.0, Path::new("C:\\v\\old\\a.md")).len(), 0);
        assert_eq!(
            list(&dir.0, Path::new("C:\\v\\older.md")).len(),
            1,
            "a name that only starts the same stays"
        );
    }

    #[test]
    fn rejects_ids_that_are_not_ours() {
        let dir = TempDir::new("hist-id");
        assert!(read(&dir.0, Path::new("a"), "../../secret").is_err());
        assert!(read(&dir.0, Path::new("a"), "").is_err());
    }
}
