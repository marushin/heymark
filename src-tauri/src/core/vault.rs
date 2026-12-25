use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub children: Option<Vec<FileNode>>,
}

/// Where deleted files go when the drive has no recycle bin (see `fsops::trash`).
pub const TRASH_DIR: &str = ".trash";
/// Folders that are never worth listing (and can be huge).
const SKIPPED_DIRS: [&str; 6] = [
    ".git",
    "node_modules",
    TRASH_DIR,
    // Synology NAS: thumbnails, deleted files and Drive's own state.
    "@eaDir",
    "#recycle",
    ".SynologyWorkingDirectory",
];
/// Hard recursion limit, so a pathological tree cannot overflow the stack.
const MAX_DEPTH: usize = 32;

/// Whether `name`, found directly inside `parent`, should be left out of the vault.
/// `target` is an ordinary word, so it is only skipped where it is Rust build output.
pub fn is_skipped_dir(parent: &Path, name: &str) -> bool {
    SKIPPED_DIRS.contains(&name) || (name == "target" && parent.join("Cargo.toml").is_file())
}

fn has_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| extensions.iter().any(|x| e.eq_ignore_ascii_case(x)))
}

pub fn is_supported_file(path: &Path) -> bool {
    has_extension(path, &["md", "txt", "json", "svg"])
}

pub fn is_markdown(path: &Path) -> bool {
    has_extension(path, &["md"])
}

pub fn scan_vault(root: &Path) -> Vec<FileNode> {
    scan_dir(root, 0)
}

/// Every supported file under `root`, in tree order.
pub fn list_files(root: &Path) -> Vec<PathBuf> {
    fn collect(nodes: Vec<FileNode>, out: &mut Vec<PathBuf>) {
        for node in nodes {
            match node.children {
                Some(children) => collect(children, out),
                None => out.push(PathBuf::from(node.path)),
            }
        }
    }
    let mut out = Vec::new();
    collect(scan_vault(root), &mut out);
    out
}

fn scan_dir(root: &Path, depth: usize) -> Vec<FileNode> {
    let mut nodes = Vec::new();

    if depth >= MAX_DEPTH {
        return nodes;
    }

    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            // `DirEntry::file_type` does not follow symlinks/junctions, so link cycles are
            // skipped instead of recursed into.
            let file_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if file_type.is_symlink() {
                continue;
            }

            let path = entry.path();
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();

            if file_type.is_dir() {
                if is_skipped_dir(root, &name) {
                    continue;
                }
                let children = scan_dir(&path, depth + 1);
                nodes.push(FileNode {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: true,
                    children: Some(children),
                });
            } else if is_supported_file(&path) {
                nodes.push(FileNode {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: false,
                    children: None,
                });
            }
        }
    }

    // Sort directories first, then files
    nodes.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    nodes
}

#[cfg(test)]
mod tests {
    use super::super::document::tests::TempDir;
    use super::*;

    #[test]
    fn target_is_only_skipped_next_to_a_cargo_project() {
        let dir = TempDir::new("vault-target");
        dir.file("goals/target/plan.md", "");
        dir.file("app/Cargo.toml", "");
        dir.file("app/target/notes.md", "");
        dir.file(".trash/old.md", "");
        dir.file("icon.svg", "");
        let names: Vec<String> = list_files(&dir.0)
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, ["plan.md", "icon.svg"]);
    }
}
