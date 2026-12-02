use std::{fs, path::PathBuf, sync::Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::error::{MpError, MpResult};
use crate::models::{self, ModelInfo};

/// Where models live: `<app_data_dir>/mediapipe/models/`.
#[derive(Default)]
pub struct ModelState {
    models_dir: Mutex<Option<PathBuf>>,
}

#[derive(Serialize)]
pub struct InitPayload {
    /// Crate version, handy for diagnostics.
    pub version: &'static str,
    pub models_dir: String,
    /// Models already present and verified in the cache.
    pub cached: Vec<&'static str>,
}

#[derive(Serialize, Clone)]
pub struct ModelStatus {
    pub name: &'static str,
    /// `cached` (already on disk) or `downloaded` (fetched now) or `release`/`official` source.
    pub status: &'static str,
    pub source: Option<&'static str>,
    pub path: String,
    pub size: u64,
}

#[derive(Serialize, Clone)]
pub struct DownloadProgress {
    pub name: &'static str,
    pub received: u64,
    /// 0 when the server did not send Content-Length.
    pub total: u64,
}

pub const PROGRESS_EVENT: &str = "mediapipe://model-progress";

fn models_dir<R: Runtime>(app: &AppHandle<R>) -> MpResult<PathBuf> {
    let state: State<'_, ModelState> = app.state();
    let guard = state
        .models_dir
        .lock()
        .map_err(|e| MpError::io(format!("state lock: {e}")))?;
    guard
        .clone()
        .ok_or_else(|| MpError::new(crate::error::NOT_INITIALIZED, "call init() first"))
}

fn status_for(
    info: &'static ModelInfo,
    path: PathBuf,
    status: &'static str,
    source: Option<&'static str>,
) -> ModelStatus {
    let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    ModelStatus {
        name: info.name,
        status,
        source,
        path: path.display().to_string(),
        size,
    }
}

/// Creates the cache directory and reports what is already there. Idempotent.
#[tauri::command]
pub fn init<R: Runtime>(app: AppHandle<R>) -> MpResult<InitPayload> {
    let dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| MpError::io(format!("resolve app data dir: {e}")))?
        .join("mediapipe")
        .join("models");
    fs::create_dir_all(&dir).map_err(|e| MpError::io(format!("create {}: {e}", dir.display())))?;

    let state: State<'_, ModelState> = app.state();
    *state
        .models_dir
        .lock()
        .map_err(|e| MpError::io(format!("state lock: {e}")))? = Some(dir.clone());

    let cached = models::MODELS
        .iter()
        .filter(|m| models::resolve_local(&dir, m).is_ok())
        .map(|m| m.name)
        .collect();

    Ok(InitPayload {
        version: env!("CARGO_PKG_VERSION"),
        models_dir: dir.display().to_string(),
        cached,
    })
}

/// Local-only: never touches the network. `MP_MODEL_MISSING` if not cached.
#[tauri::command]
pub fn ensure_model<R: Runtime>(app: AppHandle<R>, name: &str) -> MpResult<ModelStatus> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let path = models::resolve_local(&dir, info)?;
    Ok(status_for(info, path, "cached", None))
}

/// Downloads (this repo's Releases first, official bucket second), verifies, writes atomically.
/// Guarded by the separate `allow-download` permission.
#[tauri::command]
pub async fn download_model<R: Runtime>(app: AppHandle<R>, name: String) -> MpResult<ModelStatus> {
    let info = models::find(&name)?;
    let dir = models_dir(&app)?;
    let app2 = app.clone();

    let outcome = tauri::async_runtime::spawn_blocking(move || {
        models::download(info, move |received, total| {
            let _ = app2.emit(
                PROGRESS_EVENT,
                DownloadProgress {
                    name: info.name,
                    received,
                    total,
                },
            );
        })
    })
    .await
    .map_err(|e| MpError::io(format!("download task panicked: {e}")))??;

    let path = models::local_path(&dir, info);
    models::write_atomic(&path, &outcome.bytes)?;
    Ok(status_for(info, path, "downloaded", Some(outcome.source)))
}

/// Returns the raw model bytes (as an ArrayBuffer in JS) after re-verifying the hash.
#[tauri::command]
pub fn read_model<R: Runtime>(app: AppHandle<R>, name: &str) -> MpResult<tauri::ipc::Response> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let path = models::resolve_local(&dir, info)?;
    let bytes =
        fs::read(&path).map_err(|e| MpError::io(format!("read {}: {e}", path.display())))?;
    Ok(tauri::ipc::Response::new(bytes))
}
