use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};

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

/// Per-model mutual exclusion: concurrent `download_model` calls for the same
/// model fetch it once; latecomers find the verified file and report `cached`.
type DownloadLocks = Mutex<HashMap<&'static str, Arc<Mutex<()>>>>;

fn download_lock(name: &'static str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<DownloadLocks> = OnceLock::new();
    let locks = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = locks.lock().unwrap_or_else(|e| e.into_inner());
    guard.entry(name).or_default().clone()
}

/// Creates the cache directory and reports what is already there. Idempotent.
#[tauri::command]
pub async fn init<R: Runtime>(app: AppHandle<R>) -> MpResult<InitPayload> {
    let dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| MpError::io(format!("resolve app data dir: {e}")))?
        .join("mediapipe")
        .join("models");

    let scan_dir = dir.clone();
    let cached = tauri::async_runtime::spawn_blocking(move || -> MpResult<Vec<&'static str>> {
        fs::create_dir_all(&scan_dir)
            .map_err(|e| MpError::io(format!("create {}: {e}", scan_dir.display())))?;
        Ok(models::MODELS
            .iter()
            .filter(|m| models::resolve_local(&scan_dir, m).is_ok())
            .map(|m| m.name)
            .collect())
    })
    .await
    .map_err(|e| MpError::io(format!("init task panicked: {e}")))??;

    let state: State<'_, ModelState> = app.state();
    *state
        .models_dir
        .lock()
        .map_err(|e| MpError::io(format!("state lock: {e}")))? = Some(dir.clone());

    Ok(InitPayload {
        version: env!("CARGO_PKG_VERSION"),
        models_dir: dir.display().to_string(),
        cached,
    })
}

/// Local-only: never touches the network. `MP_MODEL_MISSING` if not cached.
#[tauri::command]
pub async fn ensure_model<R: Runtime>(app: AppHandle<R>, name: &str) -> MpResult<ModelStatus> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let path = tauri::async_runtime::spawn_blocking(move || models::resolve_local(&dir, info))
        .await
        .map_err(|e| MpError::io(format!("verify task panicked: {e}")))?;
    let path = path?;
    Ok(status_for(info, path, "cached", None))
}

/// Downloads (this repo's Releases first, official bucket second), verifies, writes atomically.
/// Guarded by the separate `allow-download` permission. Concurrent calls for the
/// same model download once; the rest see `cached`.
#[tauri::command]
pub async fn download_model<R: Runtime>(app: AppHandle<R>, name: String) -> MpResult<ModelStatus> {
    let info = models::find(&name)?;
    let dir = models_dir(&app)?;
    let app2 = app.clone();
    let lock = download_lock(info.name);
    let dl_dir = dir.clone();

    let outcome = tauri::async_runtime::spawn_blocking(
        move || -> MpResult<Option<models::DownloadOutcome>> {
            let _guard = lock
                .lock()
                .map_err(|e| MpError::io(format!("download lock: {e}")))?;
            // A concurrent call may have finished the download while we waited.
            if models::resolve_local(&dl_dir, info).is_ok() {
                return Ok(None);
            }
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
            .map(Some)
        },
    )
    .await
    .map_err(|e| MpError::io(format!("download task panicked: {e}")))?;

    let path = models::local_path(&dir, info);
    match outcome? {
        Some(outcome) => {
            models::write_atomic(&path, &outcome.bytes)?;
            Ok(status_for(info, path, "downloaded", Some(outcome.source)))
        }
        None => Ok(status_for(info, path, "cached", None)),
    }
}

/// Returns the raw model bytes (as an ArrayBuffer in JS) after re-verifying the hash.
#[tauri::command]
pub async fn read_model<R: Runtime>(
    app: AppHandle<R>,
    name: &str,
) -> MpResult<tauri::ipc::Response> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || models::read_verified(&dir, info))
        .await
        .map_err(|e| MpError::io(format!("read task panicked: {e}")))?;
    Ok(tauri::ipc::Response::new(bytes?))
}
