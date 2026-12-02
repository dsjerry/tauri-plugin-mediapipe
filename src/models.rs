//! Model manifest, verification, download and on-disk cache.
//!
//! Resolution order (see README): local copy → this repo's GitHub Releases →
//! official MediaPipe bucket. Every file is verified against a pinned SHA256
//! before it is written; nothing is cached on mismatch.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use sha2::{Digest, Sha256};

use crate::error::{
    MpError, MpResult, MODEL_CORRUPT, MODEL_DOWNLOAD_FAILED, MODEL_MISSING, UNKNOWN_MODEL,
};

#[derive(Debug)]
pub struct ModelInfo {
    pub name: &'static str,
    pub file: &'static str,
    pub sha256: &'static str,
    pub size: u64,
    pub official_url: &'static str,
}

/// Rolling tag holding the model assets of this repo's Releases.
const RELEASES_BASE: &str =
    "https://github.com/dsjerry/tauri-plugin-mediapipe/releases/download/models";

pub const MODELS: &[ModelInfo] = &[
    ModelInfo {
        name: "hand_landmarker",
        file: "hand_landmarker.task",
        sha256: "fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1",
        size: 7_819_105,
        official_url: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
    },
    ModelInfo {
        name: "gesture_recognizer",
        file: "gesture_recognizer.task",
        sha256: "97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482",
        size: 8_373_440,
        official_url: "https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/latest/gesture_recognizer.task",
    },
];

pub fn find(name: &str) -> MpResult<&'static ModelInfo> {
    MODELS.iter().find(|m| m.name == name).ok_or_else(|| {
        MpError::new(
            UNKNOWN_MODEL,
            format!(
                "unknown model '{name}'; known: {}",
                known_names().join(", ")
            ),
        )
    })
}

pub fn known_names() -> Vec<&'static str> {
    MODELS.iter().map(|m| m.name).collect()
}

pub fn local_path(models_dir: &Path, info: &ModelInfo) -> PathBuf {
    models_dir.join(info.file)
}

/// Returns Ok(()) if the file exists and matches the pinned hash.
pub fn verify_file(path: &Path, info: &ModelInfo) -> MpResult<()> {
    let mut f =
        fs::File::open(path).map_err(|e| MpError::io(format!("open {}: {e}", path.display())))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut f, &mut hasher)
        .map_err(|e| MpError::io(format!("read {}: {e}", path.display())))?;
    let digest = hex(&hasher.finalize());
    if digest == info.sha256 {
        Ok(())
    } else {
        Err(MpError::new(
            MODEL_CORRUPT,
            format!(
                "{} has sha256 {digest}, expected {}; delete the cached file and run ensureModel again",
                info.name, info.sha256
            ),
        ))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Download sources in priority order: this repo's Releases first, official bucket second.
fn sources(info: &ModelInfo) -> Vec<(&'static str, String)> {
    vec![
        ("release", format!("{RELEASES_BASE}/{}", info.file)),
        ("official", info.official_url.to_string()),
    ]
}

pub struct DownloadOutcome {
    pub bytes: Vec<u8>,
    pub source: &'static str,
}

/// Downloads with progress callbacks `(received, total)`. Tries each source in
/// turn; the last error is reported if all of them fail.
pub fn download(
    info: &ModelInfo,
    mut on_progress: impl FnMut(u64, u64) + Send,
) -> MpResult<DownloadOutcome> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent("tauri-plugin-mediapipe")
        .build();

    let mut last_err = String::new();
    for (source, url) in sources(info) {
        match fetch(&agent, &url, &mut on_progress) {
            Ok(bytes) => {
                let digest = hex(&Sha256::digest(&bytes));
                if digest != info.sha256 {
                    last_err = format!("{url}: sha256 {digest} does not match manifest");
                    continue;
                }
                return Ok(DownloadOutcome { bytes, source });
            }
            Err(e) => last_err = e,
        }
    }
    Err(MpError::new(MODEL_DOWNLOAD_FAILED, last_err))
}

fn fetch(
    agent: &ureq::Agent,
    url: &str,
    on_progress: &mut impl FnMut(u64, u64),
) -> Result<Vec<u8>, String> {
    let resp = match agent.get(url).call() {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return Err(format!("{url}: HTTP {code}")),
        Err(e) => return Err(format!("{url}: {e}")),
    };
    let total = resp
        .header("Content-Length")
        .and_then(|v| v.parse::<u64>().ok());
    let mut reader = resp.into_reader();
    let mut buf = vec![0u8; 256 * 1024];
    let mut out = Vec::with_capacity(total.unwrap_or(info_hint()) as usize);
    let mut received = 0u64;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("{url}: read {e}"))?;
        if n == 0 {
            break;
        }
        received += n as u64;
        out.extend_from_slice(&buf[..n]);
        on_progress(received, total.unwrap_or(0));
    }
    Ok(out)
}

fn info_hint() -> u64 {
    8 * 1024 * 1024
}

/// Write to `<path>.tmp` then rename, so a crash never leaves a half file under the real name.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> MpResult<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|e| MpError::io(format!("create {}: {e}", dir.display())))?;
    }
    let tmp = path.with_extension("task.tmp");
    fs::write(&tmp, bytes).map_err(|e| MpError::io(format!("write {}: {e}", tmp.display())))?;
    fs::rename(&tmp, path).map_err(|e| MpError::io(format!("rename {}: {e}", path.display())))?;
    Ok(())
}

/// Local-only resolution: cached file → Ok; missing → MODEL_MISSING; bad hash → MODEL_CORRUPT.
pub fn resolve_local(models_dir: &Path, info: &ModelInfo) -> MpResult<PathBuf> {
    let path = local_path(models_dir, info);
    if !path.exists() {
        return Err(MpError::new(
            MODEL_MISSING,
            format!(
                "{} is not cached; call ensureModel with download enabled",
                info.name
            ),
        ));
    }
    verify_file(&path, info)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_known_models() {
        assert_eq!(
            find("hand_landmarker").unwrap().file,
            "hand_landmarker.task"
        );
        assert_eq!(
            find("gesture_recognizer").unwrap().file,
            "gesture_recognizer.task"
        );
        assert!(find("nope").unwrap_err().code == UNKNOWN_MODEL);
    }

    #[test]
    fn verifies_content_hash() {
        let dir = std::env::temp_dir().join(format!("mp-test-{}", std::process::id()));
        let info = ModelInfo {
            name: "t",
            file: "t.task",
            sha256: Box::leak(hex(&Sha256::digest(b"hello")).into_boxed_str()),
            size: 5,
            official_url: "",
        };
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hello").unwrap();
        assert!(verify_file(&path, &info).is_ok());
        write_atomic(&path, b"world").unwrap();
        assert_eq!(verify_file(&path, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn release_url_comes_before_official() {
        let s = sources(&MODELS[0]);
        assert!(s[0].1.starts_with(RELEASES_BASE));
        assert!(s[1].1.starts_with("https://storage.googleapis.com/"));
    }
}
