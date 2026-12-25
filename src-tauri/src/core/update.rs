//! Updating the app from its GitHub releases.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub notes: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub downloaded: usize,
    pub total: Option<u64>,
}

/// Only an installed copy can replace itself. The portable exe would start the installer and
/// leave the old exe behind, so it keeps linking to the release page.
fn is_installed() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    if cfg!(windows) {
        exe.with_file_name("uninstall.exe").is_file()
    } else {
        cfg!(target_os = "macos") && exe.to_string_lossy().contains(".app/Contents/")
    }
}

pub async fn check(app: &AppHandle) -> Result<Option<UpdateInfo>, String> {
    if !is_installed() {
        return Ok(None);
    }
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    Ok(update.map(|u| UpdateInfo {
        version: u.version,
        notes: u.body.unwrap_or_default(),
    }))
}

/// Download, verify the signature, install and restart. On Windows the installer takes over
/// and this process exits, so the caller must have saved everything first.
pub async fn install(app: &AppHandle, progress: Channel<Progress>) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("이미 최신 버전입니다.")?;
    let mut downloaded = 0;
    update
        .download_and_install(
            |chunk, total| {
                downloaded += chunk;
                let _ = progress.send(Progress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    app.restart()
}
