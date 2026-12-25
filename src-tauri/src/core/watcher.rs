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
        let mut roots = Vec::new();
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

        for t in targets {
            if let Ok(real) = std::fs::canonicalize(&t.path) {
                roots.push((real, PathBuf::from(&t.path)));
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
                    .map(|p| as_requested(p, &roots))
                    .filter(|p| is_relevant(p))
                    .map(|p| describe(&p))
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

/// macOS reports real paths: for a folder opened through a symbolic link they do not start
/// with the path the user opened, which is what the frontend knows its files by.
fn as_requested(path: &Path, roots: &[(PathBuf, PathBuf)]) -> PathBuf {
    if roots
        .iter()
        .any(|(_, requested)| path.starts_with(requested))
    {
        return path.to_path_buf();
    }
    for (real, requested) in roots {
        if let Ok(rest) = path.strip_prefix(real) {
            // `join("")` would add a trailing separator.
            return if rest.as_os_str().is_empty() {
                requested.clone()
            } else {
                requested.join(rest)
            };
        }
    }
    path.to_path_buf()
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
    use std::sync::mpsc::Receiver;

    fn watch(state: &WatchState, targets: &[Target]) -> (Receiver<Vec<Change>>, Vec<String>) {
        let (tx, rx) = channel();
        let report = move |changes| {
            let _ = tx.send(changes);
        };
        let failed = state.watch(targets, report).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        (rx, failed)
    }

    /// Wait until `path` is reported as existing or not. A system may split one burst into
    /// several reports. None of them may contain files the app does not show.
    fn expect(rx: &Receiver<Vec<Change>>, path: &Path, exists: bool) {
        let end = Instant::now() + Duration::from_secs(5);
        let mut seen = Vec::new();
        while let Ok(changes) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
            assert!(
                changes
                    .iter()
                    .all(|c| !c.path.contains(".git") && !c.path.ends_with(".png")),
                "noise in {changes:?}"
            );
            if changes
                .iter()
                .any(|c| Path::new(&c.path) == path && c.exists == exists)
            {
                return;
            }
            seen.extend(changes);
        }
        panic!("no report of {path:?} with exists={exists}, only {seen:?}");
    }

    fn target(path: &Path, recursive: bool) -> Target {
        Target {
            path: path.to_string_lossy().to_string(),
            recursive,
        }
    }

    #[test]
    fn reports_changes_and_ignores_noise() {
        let dir = TempDir::new("watch");
        let note = dir.file("sub/note.md", "1");
        dir.file(".git/HEAD", "x");
        let missing = target(&dir.0.join("nope"), false);
        let state = WatchState::default();
        let (rx, failed) = watch(&state, &[target(&dir.0, true), missing.clone()]);
        assert_eq!(failed, [missing.path]);

        std::fs::write(dir.0.join(".git/HEAD"), "y").unwrap();
        std::fs::write(dir.0.join("photo.png"), "y").unwrap();
        std::fs::write(&note, "2").unwrap();
        expect(&rx, &note, true);
        std::fs::remove_file(&note).unwrap();
        expect(&rx, &note, false);
    }

    #[cfg(unix)]
    #[test]
    fn reports_a_folder_opened_through_a_link_by_the_path_that_was_opened() {
        let dir = TempDir::new("watch-link");
        dir.file("real/note.md", "1");
        let link = dir.0.join("link");
        std::os::unix::fs::symlink(dir.0.join("real"), &link).unwrap();
        let state = WatchState::default();
        let (rx, _) = watch(&state, &[target(&link, true)]);
        std::fs::write(dir.0.join("real/note.md"), "2").unwrap();
        expect(&rx, &link.join("note.md"), true);
    }

    #[test]
    fn maps_real_paths_back_to_the_opened_ones() {
        let roots = [
            (PathBuf::from("/private/v"), PathBuf::from("/v")),
            (PathBuf::from("/data/notes"), PathBuf::from("/data/notes")),
        ];
        let map = |p: &str| as_requested(Path::new(p), &roots);
        assert_eq!(map("/private/v/a/b.md"), Path::new("/v/a/b.md"));
        assert_eq!(map("/private/v").to_string_lossy(), "/v");
        assert_eq!(map("/v/a.md"), Path::new("/v/a.md"));
        assert_eq!(map("/data/notes/a.md"), Path::new("/data/notes/a.md"));
        assert_eq!(map("/private/vault/a.md"), Path::new("/private/vault/a.md"));
    }
}
