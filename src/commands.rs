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

/// One entry of the model manifest plus its current cache state. `error` is the
/// `MP_*` code explaining why an uncached model is unavailable (`MP_MODEL_MISSING`
/// or `MP_MODEL_CORRUPT`).
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub name: &'static str,
    pub file: &'static str,
    pub sha256: &'static str,
    pub expected_size: u64,
    pub cached: bool,
    pub actual_size: Option<u64>,
    pub path: String,
    pub error: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitPayload {
    /// Crate version, handy for diagnostics.
    pub version: &'static str,
    pub models_dir: String,
    /// Models already present and verified in the cache.
    pub cached: Vec<&'static str>,
    /// Manifest + cache status for every known model.
    pub models: Vec<ModelEntry>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub name: &'static str,
    /// `cached` (already on disk) or `downloaded` (fetched now).
    pub status: &'static str,
    /// `release` or `official` when downloaded; `null` for a cached model.
    pub source: Option<&'static str>,
    pub path: String,
    pub size: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub name: &'static str,
    pub received: u64,
    /// 0 when the server did not send Content-Length.
    pub total: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveResult {
    pub name: &'static str,
    pub removed: bool,
    pub path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub name: &'static str,
    pub path: String,
    pub size: u64,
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

fn entry_for(info: &'static ModelInfo, dir: &std::path::Path) -> ModelEntry {
    let path = models::local_path(dir, info);
    let actual_size = fs::metadata(&path).ok().map(|m| m.len());
    let (cached, error) = match models::resolve_local(dir, info) {
        Ok(_) => (true, None),
        Err(e) => (false, Some(e.code)),
    };
    ModelEntry {
        name: info.name,
        file: info.file,
        sha256: info.sha256,
        expected_size: info.size,
        cached,
        actual_size,
        path: path.display().to_string(),
        error,
    }
}

fn scan_models(dir: &std::path::Path) -> Vec<ModelEntry> {
    models::MODELS.iter().map(|m| entry_for(m, dir)).collect()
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

/// `force` always fetches; otherwise an already verified cache is reused.
fn needs_download(force: bool, cache_ok: bool) -> bool {
    force || !cache_ok
}

/// Creates the cache directory, reports what is already there, and remembers the
/// directory for later commands. Idempotent.
#[tauri::command]
pub async fn init<R: Runtime>(app: AppHandle<R>) -> MpResult<InitPayload> {
    let dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|e| MpError::io(format!("resolve app data dir: {e}")))?
        .join("mediapipe")
        .join("models");

    // Skip the directory creation when a previous init already published this
    // directory and it still exists.
    let already_ready = {
        let state: State<'_, ModelState> = app.state();
        let guard = state
            .models_dir
            .lock()
            .map_err(|e| MpError::io(format!("state lock: {e}")))?;
        matches!(guard.as_ref(), Some(existing) if *existing == dir && existing.is_dir())
    };

    if !already_ready {
        let create_dir = dir.clone();
        tauri::async_runtime::spawn_blocking(move || -> MpResult<()> {
            fs::create_dir_all(&create_dir)
                .map_err(|e| MpError::io(format!("create {}: {e}", create_dir.display())))
        })
        .await
        .map_err(|e| MpError::io(format!("init task panicked: {e}")))??;
    }

    // Publish the directory only after it exists, so a failed create never
    // leaves state pointing at a missing directory.
    {
        let state: State<'_, ModelState> = app.state();
        *state
            .models_dir
            .lock()
            .map_err(|e| MpError::io(format!("state lock: {e}")))? = Some(dir.clone());
    }

    let scan_dir = dir;
    let payload = tauri::async_runtime::spawn_blocking(move || -> MpResult<InitPayload> {
        let models = scan_models(&scan_dir);
        let cached = models.iter().filter(|m| m.cached).map(|m| m.name).collect();
        Ok(InitPayload {
            version: env!("CARGO_PKG_VERSION"),
            models_dir: scan_dir.display().to_string(),
            cached,
            models,
        })
    })
    .await
    .map_err(|e| MpError::io(format!("init task panicked: {e}")))??;

    Ok(payload)
}

/// Local-only: never touches the network. `MP_MODEL_MISSING` if not cached.
#[tauri::command]
pub async fn ensure_model<R: Runtime>(app: AppHandle<R>, name: &str) -> MpResult<ModelStatus> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let path = tauri::async_runtime::spawn_blocking(move || models::resolve_local(&dir, info))
        .await
        .map_err(|e| MpError::io(format!("verify task panicked: {e}")))??;
    Ok(status_for(info, path, "cached", None))
}

/// Downloads (this repo's Releases first, official bucket second), verifies and
/// writes atomically. Guarded by the separate `allow-download` permission.
/// `force` re-downloads even when a verified copy exists. Concurrent calls for
/// the same model download once; the rest see `cached`.
#[tauri::command]
pub async fn download_model<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    force: Option<bool>,
) -> MpResult<ModelStatus> {
    let info = models::find(&name)?;
    let dir = models_dir(&app)?;
    let force = force.unwrap_or(false);
    let app2 = app.clone();
    let lock = download_lock(info.name);
    let dl_dir = dir.clone();

    let source = tauri::async_runtime::spawn_blocking(move || -> MpResult<Option<&'static str>> {
        let _guard = lock
            .lock()
            .map_err(|e| MpError::io(format!("download lock: {e}")))?;
        // A concurrent call may have finished the download while we waited.
        if !needs_download(force, models::resolve_local(&dl_dir, info).is_ok()) {
            return Ok(None);
        }
        let outcome = models::download(info, move |received, total| {
            let _ = app2.emit(
                PROGRESS_EVENT,
                DownloadProgress {
                    name: info.name,
                    received,
                    total,
                },
            );
        })?;
        let path = models::local_path(&dl_dir, info);
        models::write_atomic(&path, &outcome.bytes)?;
        Ok(Some(outcome.source))
    })
    .await
    .map_err(|e| MpError::io(format!("download task panicked: {e}")))??;

    let path = models::local_path(&dir, info);
    Ok(match source {
        Some(source) => status_for(info, path, "downloaded", Some(source)),
        None => status_for(info, path, "cached", None),
    })
}

/// Returns the raw model bytes (as an ArrayBuffer in JS) after verifying the
/// hash. Re-reading an unchanged file does not re-hash it.
#[tauri::command]
pub async fn read_model<R: Runtime>(
    app: AppHandle<R>,
    name: &str,
) -> MpResult<tauri::ipc::Response> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || models::read_verified(&dir, info))
        .await
        .map_err(|e| MpError::io(format!("read task panicked: {e}")))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Disk-only: imports a bundled model file from `source_path` into the cache
/// after verifying its size and SHA256 against the manifest. Guarded by the
/// default permission set (no network access needed).
#[tauri::command]
pub async fn import_model<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    source_path: String,
) -> MpResult<ImportResult> {
    let info = models::find(&name)?;
    let dir = models_dir(&app)?;
    let source = PathBuf::from(source_path);
    // Take the same per-model lock as download/remove so an import cannot race
    // a download or removal writing/renaming the same cached file.
    let lock = download_lock(info.name);
    let path = tauri::async_runtime::spawn_blocking(move || -> MpResult<PathBuf> {
        let _guard = lock
            .lock()
            .map_err(|e| MpError::io(format!("download lock: {e}")))?;
        models::import_into(&dir, info, &source)
    })
    .await
    .map_err(|e| MpError::io(format!("import task panicked: {e}")))??;
    Ok(ImportResult {
        name: info.name,
        path: path.display().to_string(),
        size: info.size,
    })
}

/// Disk-only: manifest + cache status for every model.
#[tauri::command]
pub async fn list_models<R: Runtime>(app: AppHandle<R>) -> MpResult<Vec<ModelEntry>> {
    let dir = models_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || Ok(scan_models(&dir)))
        .await
        .map_err(|e| MpError::io(format!("list task panicked: {e}")))?
}

/// Disk-only: deletes a cached model (useful after `MP_MODEL_CORRUPT`) and any
/// temp file left by an interrupted download. `removed: false` means no file.
#[tauri::command]
pub async fn remove_model<R: Runtime>(app: AppHandle<R>, name: &str) -> MpResult<RemoveResult> {
    let info = models::find(name)?;
    let dir = models_dir(&app)?;
    let path = models::local_path(&dir, info);
    // Take the same per-model lock as `download_model` so a removal cannot
    // race a download writing/renaming the same file.
    let lock = download_lock(info.name);
    let removed = tauri::async_runtime::spawn_blocking(move || -> MpResult<bool> {
        let _guard = lock
            .lock()
            .map_err(|e| MpError::io(format!("download lock: {e}")))?;
        models::remove_cached(&dir, info)
    })
    .await
    .map_err(|e| MpError::io(format!("remove task panicked: {e}")))??;
    Ok(RemoveResult {
        name: info.name,
        removed,
        path: path.display().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payloads_use_camel_case_field_names() {
        // Tauri return payloads are plain serde output; JS expects camelCase.
        let entry = ModelEntry {
            name: "hand_landmarker",
            file: "hand_landmarker.task",
            sha256: "abc",
            expected_size: 5,
            cached: false,
            actual_size: None,
            path: "/tmp/hand_landmarker.task".into(),
            error: Some("MP_MODEL_MISSING"),
        };
        let init = serde_json::to_value(InitPayload {
            version: "test",
            models_dir: "/tmp".into(),
            cached: vec![],
            models: vec![entry],
        })
        .unwrap();
        assert_eq!(init["modelsDir"], "/tmp");
        assert!(init.get("models_dir").is_none());
        assert_eq!(init["models"][0]["expectedSize"], 5);
        assert_eq!(init["models"][0]["actualSize"], serde_json::Value::Null);
        assert_eq!(init["models"][0]["error"], "MP_MODEL_MISSING");
        assert!(init["models"][0].get("expected_size").is_none());

        let status = serde_json::to_value(ModelStatus {
            name: "hand_landmarker",
            status: "cached",
            source: None,
            path: "/tmp/x".into(),
            size: 5,
        })
        .unwrap();
        assert_eq!(status["name"], "hand_landmarker");
        assert_eq!(status["source"], serde_json::Value::Null);

        let removed = serde_json::to_value(RemoveResult {
            name: "hand_landmarker",
            removed: true,
            path: "/tmp/x".into(),
        })
        .unwrap();
        assert_eq!(removed["removed"], true);

        let imported = serde_json::to_value(ImportResult {
            name: "hand_landmarker",
            path: "/tmp/model.task".into(),
            size: 5,
        })
        .unwrap();
        assert_eq!(imported["name"], "hand_landmarker");
        assert_eq!(imported["path"], "/tmp/model.task");
        assert_eq!(imported["size"], 5);
    }

    #[test]
    fn force_controls_cache_reuse() {
        assert!(!needs_download(false, true));
        assert!(needs_download(false, false));
        assert!(needs_download(true, true));
        assert!(needs_download(true, false));
    }

    #[test]
    fn entry_for_tracks_missing_cached_and_corrupt() {
        use sha2::{Digest, Sha256};
        use std::time::{SystemTime, UNIX_EPOCH};

        let dir = std::env::temp_dir().join(format!(
            "mp-entry-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let info: &'static ModelInfo = Box::leak(Box::new(ModelInfo {
            name: "t",
            file: "t.task",
            sha256: Box::leak(models::hex_for_test(&Sha256::digest(b"hello")).into_boxed_str()),
            size: 5,
            official_url: "",
        }));

        let missing = entry_for(info, &dir);
        assert!(!missing.cached);
        assert_eq!(missing.error, Some("MP_MODEL_MISSING"));
        assert_eq!(missing.actual_size, None);

        models::write_atomic(&models::local_path(&dir, info), b"hello").unwrap();
        let cached = entry_for(info, &dir);
        assert!(cached.cached, "{cached:?}");
        assert_eq!(cached.error, None);
        assert_eq!(cached.actual_size, Some(5));
        assert_eq!(cached.expected_size, 5);

        models::write_atomic(&models::local_path(&dir, info), b"nope").unwrap();
        let corrupt = entry_for(info, &dir);
        assert!(!corrupt.cached);
        assert_eq!(corrupt.error, Some("MP_MODEL_CORRUPT"));
        assert_eq!(corrupt.actual_size, Some(4));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
