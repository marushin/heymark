//! Tells the frontend when files change on disk (another app, another machine via a sync client).

use super::document::TMP_SUFFIX;
use super::vault;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Wait for this much quiet before reporting, so a burst of events becomes one.
const QUIET: Duration = Duration::from_millis(300);
/// Report at least this often while changes keep coming (large sync).
const MAX_DELAY: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Deserialize)]
pub struct Target {
    pub path: String,
    pub recursive: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Change {
    pub path: String,
    pub exists: bool,
    pub is_dir: bool,
}

/// Dropping the watcher closes its channel, which ends the reporting thread.
#[derive(Default)]
pub struct WatchState(Mutex<Option<RecommendedWatcher>>);

impl WatchState {
    /// Watch exactly `targets`, replacing what was watched before. Returns the paths that
    /// could not be watched; the caller still has the version check when saving.
    pub fn watch(
        &self,
        targets: &[Target],
        report: impl Fn(Vec<Change>) + Send + 'static,
    ) -> Result<Vec<String>, String> {
        let (tx, rx) = channel::<Vec<PathBuf>>();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if let Ok(event) = event {
                    if !matches!(event.kind, notify::EventKind::Access(_)) {
                        let _ = tx.send(event.paths);
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        let mut failed = Vec::new();
        for t in targets {
            let mode = if t.recursive {
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            };
            if watcher.watch(Path::new(&t.path), mode).is_err() {
                failed.push(t.path.clone());
            }
        }

        std::thread::spawn(move || {
            while let Ok(first) = rx.recv() {
                let started = Instant::now();
                let mut paths: BTreeSet<PathBuf> = first.into_iter().collect();
                let open = loop {
                    if started.elapsed() >= MAX_DELAY {
                        break true;
                    }
                    match rx.recv_timeout(QUIET) {
                        Ok(more) => paths.extend(more),
                        Err(RecvTimeoutError::Timeout) => break true,
                        Err(RecvTimeoutError::Disconnected) => break false,
                    }
                };
                let changes: Vec<Change> = paths
                    .iter()
                    .filter(|p| is_relevant(p))
                    .map(|p| describe(p))
                    .collect();
                if open && !changes.is_empty() {
                    report(changes);
                }
            }
        });

        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(watcher);
        Ok(failed)
    }
}

fn describe(path: &Path) -> Change {
    let meta = std::fs::metadata(path).ok();
    Change {
        path: path.to_string_lossy().to_string(),
        exists: meta.is_some(),
        is_dir: meta.is_some_and(|m| m.is_dir()),
    }
}

/// Leaves out our own temporary files, skipped folders, and files the app does not show.
/// A path without an extension can be a folder that no longer exists.
fn is_relevant(path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    if name.ends_with(TMP_SUFFIX) {
        return false;
    }
    let mut parent = PathBuf::new();
    for part in path.components() {
        if vault::is_skipped_dir(&parent, &part.as_os_str().to_string_lossy()) {
            return false;
        }
        parent.push(part);
    }
    vault::is_supported_file(path) || path.is_dir() || !path.exists()
}

#[cfg(test)]
mod tests {
    use super::super::document::tests::TempDir;
    use super::*;

    #[test]
    fn reports_changes_and_ignores_noise() {
        let dir = TempDir::new("watch");
        let note = dir.file("sub/note.md", "1");
        dir.file(".git/HEAD", "x");
        let (tx, rx) = channel();
        let state = WatchState::default();
        let target = Target {
            path: dir.0.to_string_lossy().to_string(),
            recursive: true,
        };
        let missing = Target {
            path: dir.0.join("nope").to_string_lossy().to_string(),
            recursive: false,
        };
        let failed = state
            .watch(&[target, missing.clone()], move |c| {
                let _ = tx.send(c);
            })
            .unwrap();
        assert_eq!(failed, [missing.path]);
        std::thread::sleep(Duration::from_millis(100));

        std::fs::write(dir.0.join(".git/HEAD"), "y").unwrap();
        std::fs::write(dir.0.join("photo.png"), "y").unwrap();
        std::fs::write(&note, "2").unwrap();
        let changes = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(changes
            .iter()
            .any(|c| Path::new(&c.path) == note && c.exists));
        assert!(changes
            .iter()
            .all(|c| !c.path.contains(".git") && !c.path.ends_with(".png")));

        std::fs::remove_file(&note).unwrap();
        let changes = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(changes
            .iter()
            .any(|c| Path::new(&c.path) == note && !c.exists));
    }
}
