// Prevents additional console window on Windows in release, do not remove!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod core;

use crate::core::document::{self, Document, WriteOptions, WriteOutcome};
use crate::core::fsops::{self, TrashedTo};
use crate::core::history::{self, Snapshot};
use crate::core::search::{self, FileLinks, LinkCache, SearchOptions, SearchResult};
use crate::core::secrets;
use crate::core::update::{self, Progress, UpdateInfo};
use crate::core::vault::{scan_vault, FileNode};
use crate::core::watcher::{Target, WatchState};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};

/// Files handed to the app by the OS before the frontend asked for them.
/// macOS delivers file associations as `RunEvent::Opened`, not as command-line arguments.
#[derive(Default)]
struct OpenState {
    /// True once the frontend has called `get_initial_args`; from then on files are emitted live.
    frontend_ready: bool,
    pending: Vec<String>,
}

type SharedOpenState = Mutex<OpenState>;

/// Resolve a command-line argument against the directory the launching process was in.
fn resolve_arg(arg: &str, base: &Path) -> String {
    let p = Path::new(arg);
    if p.is_relative() {
        base.join(p).to_string_lossy().to_string()
    } else {
        arg.to_string()
    }
}

#[derive(Serialize)]
struct PathInfo {
    exists: bool,
    is_dir: bool,
}

#[tauri::command]
fn path_info(path: &str) -> PathInfo {
    let meta = std::fs::metadata(path).ok();
    PathInfo {
        exists: meta.is_some(),
        is_dir: meta.is_some_and(|m| m.is_dir()),
    }
}

/// Where earlier versions of saved documents are kept.
fn history_root(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("history"))
}

// Commands that touch the disk or network run off the main thread (`async`) so the window
// never freezes. The frontend sends saves one at a time, which keeps them in order.

#[tauri::command(async)]
fn open_vault(path: &str) -> Result<Vec<FileNode>, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err("Path does not exist".to_string());
    }
    if !p.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    Ok(scan_vault(p))
}

#[tauri::command(async)]
fn read_file(path: &str) -> Result<Document, String> {
    document::read(Path::new(path))
}

#[tauri::command(async)]
fn write_file(
    app: AppHandle,
    path: &str,
    content: &str,
    options: WriteOptions,
) -> Result<WriteOutcome, String> {
    document::write(
        Path::new(path),
        content,
        &options,
        history_root(&app).as_deref(),
    )
}

#[tauri::command(async)]
fn read_binary_file(path: &str) -> Result<tauri::ipc::Response, String> {
    let bytes = std::fs::read(path).map_err(|e| document::describe(&e))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command(async)]
fn list_history(app: AppHandle, path: &str) -> Vec<history::Entry> {
    history_root(&app)
        .map(|root| history::list(&root, Path::new(path)))
        .unwrap_or_default()
}

#[tauri::command(async)]
fn read_history(app: AppHandle, path: &str, id: &str) -> Result<Document, String> {
    let root = history_root(&app).ok_or("이력 폴더를 찾을 수 없습니다.")?;
    history::read(&root, Path::new(path), id)
}

/// Keep text that is about to be discarded (the losing side of a conflict).
#[tauri::command(async)]
fn add_history(app: AppHandle, path: &str, content: &str) -> Result<(), String> {
    let root = history_root(&app).ok_or("이력 폴더를 찾을 수 없습니다.")?;
    history::add(&root, Path::new(path), content.as_bytes(), Snapshot::Always)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn search_text(
    roots: Vec<String>,
    files: Vec<String>,
    query: &str,
    options: SearchOptions,
) -> Result<SearchResult, String> {
    search::search(&roots, &files, query, &options)
}

#[tauri::command(async)]
fn scan_links(cache: State<'_, LinkCache>, roots: Vec<String>) -> Vec<FileLinks> {
    search::scan_links(&roots, &cache)
}

#[tauri::command(async)]
fn create_file(path: &str) -> Result<(), String> {
    fsops::create_file(Path::new(path))
}

#[tauri::command(async)]
fn create_dir(path: &str) -> Result<(), String> {
    fsops::create_dir(Path::new(path))
}

#[tauri::command(async)]
fn rename_path(app: AppHandle, from: &str, to: &str) -> Result<(), String> {
    let (from, to) = (Path::new(from), Path::new(to));
    fsops::rename(from, to)?;
    if let Some(root) = history_root(&app) {
        history::moved(&root, from, to);
    }
    Ok(())
}

#[tauri::command(async)]
fn trash_path(path: &str, vault_root: Option<&str>) -> Result<TrashedTo, String> {
    fsops::trash(Path::new(path), vault_root.map(Path::new))
}

/// Report changes under `targets` as `fs-changed` events. Returns the paths that cannot be watched.
#[tauri::command(async)]
fn watch_paths(
    app: AppHandle,
    state: State<'_, WatchState>,
    targets: Vec<Target>,
) -> Result<Vec<String>, String> {
    state.watch(&targets, move |changes| {
        let _ = app.emit("fs-changed", changes);
    })
}

#[tauri::command(async)]
fn secret_get(app: AppHandle, name: &str) -> Result<Option<String>, String> {
    secrets::get(&app.config().identifier, name)
}

#[tauri::command(async)]
fn secret_set(app: AppHandle, name: &str, value: &str) -> Result<(), String> {
    secrets::set(&app.config().identifier, name, value)
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    update::check(&app).await
}

#[tauri::command]
async fn install_update(app: AppHandle, progress: Channel<Progress>) -> Result<(), String> {
    update::install(&app, progress).await
}

/// Quit after the frontend has saved (see `heymark:quit-requested`).
#[tauri::command]
fn exit_app(app: AppHandle) {
    app.exit(0);
}

/// Copy an image next to the document. Never overwrites an existing, different file:
/// returns the final file name (`name.ext`, or `name-1.ext`, `name-2.ext`, ...).
#[tauri::command(async)]
fn save_image(src: &str, dest: &str) -> Result<String, String> {
    let src_path = Path::new(src);
    let dest_path = Path::new(dest);

    let parent = dest_path.parent().ok_or("invalid destination path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;

    let file_name_of = |p: &Path| -> String {
        p.file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string()
    };

    let src_canon = std::fs::canonicalize(src_path).map_err(|e| e.to_string())?;
    let stem = dest_path
        .file_stem()
        .ok_or("invalid destination path")?
        .to_string_lossy()
        .to_string();
    let ext = dest_path
        .extension()
        .map(|e| e.to_string_lossy().to_string());

    let mut candidate: PathBuf = dest_path.to_path_buf();
    let mut n: u32 = 0;
    while candidate.exists() {
        // The picked image already is the destination file: nothing to copy.
        if std::fs::canonicalize(&candidate)
            .map(|c| c == src_canon)
            .unwrap_or(false)
        {
            return Ok(file_name_of(&candidate));
        }
        n += 1;
        if n > 10_000 {
            return Err("could not find a free file name".to_string());
        }
        candidate = parent.join(match &ext {
            Some(e) => format!("{stem}-{n}.{e}"),
            None => format!("{stem}-{n}"),
        });
    }

    std::fs::copy(src_path, &candidate).map_err(|e| e.to_string())?;
    Ok(file_name_of(&candidate))
}

#[tauri::command(async)]
fn write_binary_file(path: &str, data: Vec<u8>) -> Result<(), String> {
    let p = Path::new(path);

    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    std::fs::write(p, data).map_err(|e| e.to_string())?;
    Ok(())
}

/// Files the app was started with, plus anything the OS delivered before the frontend was ready.
#[tauri::command]
fn get_initial_args(state: tauri::State<'_, SharedOpenState>) -> Vec<String> {
    let base = std::env::current_dir().unwrap_or_default();
    let mut args: Vec<String> = std::env::args()
        .skip(1)
        .map(|a| resolve_arg(&a, &base))
        .collect();

    if let Ok(mut s) = state.lock() {
        s.frontend_ready = true;
        for p in s.pending.drain(..) {
            if !args.contains(&p) {
                args.push(p);
            }
        }
    }
    args
}

/// The default macOS menu quits the process at once, dropping an edit that auto-save has not
/// written yet. This one asks the frontend to save first. It also leaves out "Close Window",
/// whose Cmd+W would otherwise never reach the app's own "close tab" shortcut.
#[cfg(target_os = "macos")]
fn install_macos_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    let name = app.package_info().name.clone();
    let quit = MenuItemBuilder::with_id("quit", format!("Quit {name}"))
        .accelerator("Cmd+Q")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, &name)
        .about(Some(AboutMetadata::default()))
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit)
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .fullscreen()
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        if event.id() == "quit" {
            let _ = app.emit("heymark:quit-requested", ());
        }
    });
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(SharedOpenState::default())
        .manage(WatchState::default())
        .manage(LinkCache::default())
        .setup(|_app| {
            #[cfg(target_os = "macos")]
            install_macos_menu(_app)?;
            Ok(())
        })
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // When a second instance is opened, send its arguments to the first instance,
            // resolved against the second instance's working directory, and bring the window up.
            let base = PathBuf::from(cwd);
            let files: Vec<String> = argv.iter().skip(1).map(|a| resolve_arg(a, &base)).collect();
            let _ = app.emit("open-file", &files);

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            path_info,
            open_vault,
            read_file,
            write_file,
            read_binary_file,
            save_image,
            write_binary_file,
            list_history,
            read_history,
            add_history,
            search_text,
            scan_links,
            create_file,
            create_dir,
            rename_path,
            trash_path,
            watch_paths,
            secret_get,
            secret_set,
            check_update,
            install_update,
            exit_app,
            get_initial_args
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            // macOS delivers "open with" / double-click as RunEvent::Opened. NOT COMPILED on
            // the Windows development machine: the cfg below excludes it from this build.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = _event {
                let files: Vec<String> = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().to_string())
                    .collect();
                if files.is_empty() {
                    return;
                }
                let state = _app.state::<SharedOpenState>();
                let mut guard = match state.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if guard.frontend_ready {
                    drop(guard);
                    let _ = _app.emit("open-file", &files);
                    if let Some(window) = _app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                } else {
                    guard.pending.extend(files);
                }
            }
        });
}
