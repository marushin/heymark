//! Creating, renaming and deleting files and folders from the explorer.

use super::document::describe;
use super::vault::TRASH_DIR;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrashedTo {
    /// The operating system's recycle bin.
    System,
    /// A `.trash` folder in the vault, because the drive has no recycle bin.
    Vault,
}

pub fn create_file(path: &Path) -> Result<(), String> {
    // `create_new` fails if the file exists, so an existing document is never emptied.
    std::fs::File::create_new(path)
        .map(|_| ())
        .map_err(|e| describe(&e))
}

pub fn create_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir(path).map_err(|e| describe(&e))
}

pub fn rename(from: &Path, to: &Path) -> Result<(), String> {
    // On Windows and macOS `a.md` and `A.md` are the same file, and renaming between them is fine.
    let same_file = match (std::fs::canonicalize(from), std::fs::canonicalize(to)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    // `std::fs::rename` silently replaces an existing file.
    if to.exists() && !same_file {
        return Err("같은 이름이 이미 있습니다.".to_string());
    }
    std::fs::rename(from, to).map_err(|e| describe(&e))
}

/// Move to the recycle bin. Network drives have none (Windows would delete for good), so
/// there the item goes to a `.trash` folder at the top of its vault instead.
pub fn trash(path: &Path, vault_root: Option<&Path>) -> Result<TrashedTo, String> {
    if !path.exists() {
        return Err("파일이나 폴더를 찾을 수 없습니다.".to_string());
    }
    if has_recycle_bin(path) {
        trash::delete(path).map_err(|e| format!("휴지통으로 옮기지 못했습니다. ({e})"))?;
        return Ok(TrashedTo::System);
    }
    let root = vault_root
        .filter(|r| path.starts_with(r) && *r != path)
        .or_else(|| path.parent())
        .ok_or("잘못된 경로입니다.")?;
    move_to_vault_trash(path, root)?;
    Ok(TrashedTo::Vault)
}

fn move_to_vault_trash(path: &Path, root: &Path) -> Result<PathBuf, String> {
    let dir = root.join(TRASH_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| describe(&e))?;
    let name = path.file_name().ok_or("잘못된 경로입니다.")?;
    let target = free_name(&dir, Path::new(name));
    std::fs::rename(path, &target).map_err(|e| describe(&e))?;
    Ok(target)
}

/// `name.ext`, or `name-1.ext`, `name-2.ext`, ... if taken.
fn free_name(dir: &Path, name: &Path) -> PathBuf {
    let stem = name.file_stem().unwrap_or_default().to_string_lossy();
    let ext = name
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let mut candidate = dir.join(name);
    let mut n = 0;
    while candidate.exists() {
        n += 1;
        candidate = dir.join(format!("{stem}-{n}{ext}"));
    }
    candidate
}

#[cfg(windows)]
fn has_recycle_bin(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
    }
    const DRIVE_FIXED: u32 = 3;

    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    match prefix.kind() {
        Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {
            let letter = match prefix.kind() {
                Prefix::Disk(l) | Prefix::VerbatimDisk(l) => l as char,
                _ => return false,
            };
            let root: Vec<u16> = std::ffi::OsStr::new(&format!("{letter}:\\"))
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            // SAFETY: `root` is a valid, NUL-terminated wide string that outlives the call.
            unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_FIXED }
        }
        // `\\server\share`: a network location.
        _ => false,
    }
}

#[cfg(not(windows))]
fn has_recycle_bin(_path: &Path) -> bool {
    // Finder reports an error, instead of deleting, for volumes without a trash.
    true
}

#[cfg(test)]
mod tests {
    use super::super::document::tests::TempDir;
    use super::*;

    #[test]
    fn create_and_rename_never_replace_an_existing_file() {
        let dir = TempDir::new("fsops");
        let a = dir.file("a.md", "keep a");
        let b = dir.file("b.md", "keep b");
        assert!(create_file(&a).is_err());
        assert!(rename(&a, &b).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "keep a");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "keep b");

        rename(&a, &dir.0.join("A.md")).unwrap(); // only the case changes
        rename(&dir.0.join("A.md"), &dir.0.join("c.md")).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.0.join("c.md")).unwrap(),
            "keep a"
        );
    }

    #[test]
    fn vault_trash_keeps_items_with_the_same_name() {
        let dir = TempDir::new("vault-trash");
        let first = move_to_vault_trash(&dir.file("x/note.md", "1"), &dir.0).unwrap();
        let second = move_to_vault_trash(&dir.file("y/note.md", "2"), &dir.0).unwrap();
        assert_eq!(std::fs::read_to_string(first).unwrap(), "1");
        assert_eq!(second.file_name().unwrap(), "note-1.md");
        assert_eq!(std::fs::read_to_string(second).unwrap(), "2");
    }

    #[cfg(windows)]
    #[test]
    fn network_paths_have_no_recycle_bin() {
        assert!(!has_recycle_bin(Path::new(r"\\server\share\a.md")));
        assert!(!has_recycle_bin(Path::new(r"\\?\UNC\server\share\a.md")));
        assert!(has_recycle_bin(&std::env::temp_dir()));
    }
}
