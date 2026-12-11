//! Model manifest, verification, download and on-disk cache.
//!
//! Resolution order (see README): local copy → this repo's GitHub Releases →
//! official MediaPipe bucket. Every file is verified against a pinned SHA256
//! before it is written; nothing is cached on mismatch.
//!
//! Hashing an 8 MB file on every command is wasteful, so a successful
//! verification is remembered for as long as the file's `(size, mtime)` pair
//! stays the same. `write_atomic` and `remove_cached` invalidate that entry.

use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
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

/// Identifies one on-disk state of a file.
///
/// Besides `size` and `mtime` this carries the kernel-maintained change time
/// and the inode / file index. `mtime` alone is not enough: it can be rolled
/// back by userspace (`touch -m -r ref file`), so a same-size rewrite could
/// otherwise hit the verification cache and be served as SHA256-verified.
/// `ctime` cannot be set by userspace and therefore advances on every content
/// write, even when `mtime` is restored; the inode changes when the file is
/// replaced rather than rewritten in place.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Stamp {
    len: u64,
    mtime: u64,
    ctime: u64,
    ino: u64,
}

/// Verification results keyed by path → stamp. An unchanged file is hashed at
/// most once per process; `write_atomic` / `remove_cached` invalidate entries.
fn verified_cache() -> &'static Mutex<HashMap<PathBuf, Stamp>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Stamp>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_stamp(path: &Path) -> MpResult<Stamp> {
    let meta =
        fs::metadata(path).map_err(|e| MpError::io(format!("stat {}: {e}", path.display())))?;
    Ok(stamp_of(path, &meta))
}

/// The Windows change time (`FILE_BASIC_INFO.ChangeTime`): it is maintained by
/// the filesystem and, unlike the modification time, cannot be set by
/// userspace — `SetFileTime` only covers creation / access / write times.
#[cfg(windows)]
fn windows_change_time(path: &Path) -> Option<u64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO,
    };

    let file = fs::File::open(path).ok()?;
    let handle: HANDLE = file.as_raw_handle();
    let mut info = FILE_BASIC_INFO::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            std::ptr::addr_of_mut!(info).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(info.ChangeTime as u64)
}

#[cfg(unix)]
fn stamp_of(_path: &Path, meta: &fs::Metadata) -> Stamp {
    use std::os::unix::fs::MetadataExt;
    Stamp {
        len: meta.len(),
        mtime: meta.mtime() as u64 * 1_000_000_000 + meta.mtime_nsec() as u64,
        // ctime is maintained by the kernel and cannot be set by userspace.
        ctime: meta.ctime() as u64 * 1_000_000_000 + meta.ctime_nsec() as u64,
        ino: meta.ino(),
    }
}

#[cfg(windows)]
fn stamp_of(path: &Path, meta: &fs::Metadata) -> Stamp {
    use std::os::windows::fs::MetadataExt;
    Stamp {
        len: meta.len(),
        // 100ns intervals since the Windows epoch.
        mtime: meta.last_write_time(),
        // The kernel change time advances on every write, even when the
        // modification time is rolled back; fall back to the creation time
        // (which changes when the file is replaced) if it is unavailable.
        ctime: windows_change_time(path).unwrap_or_else(|| meta.creation_time()),
        ino: 0,
    }
}

#[cfg(not(any(unix, windows)))]
fn stamp_of(_path: &Path, meta: &fs::Metadata) -> Stamp {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    Stamp {
        len: meta.len(),
        mtime,
        ctime: 0,
        ino: 0,
    }
}

fn cache_get(path: &Path, stamp: Stamp) -> bool {
    verified_cache()
        .lock()
        .map(|c| c.get(path) == Some(&stamp))
        .unwrap_or(false)
}

fn cache_put(path: &Path, stamp: Stamp) {
    if let Ok(mut c) = verified_cache().lock() {
        c.insert(path.to_path_buf(), stamp);
    }
}

fn cache_invalidate(path: &Path) {
    if let Ok(mut c) = verified_cache().lock() {
        c.remove(path);
    }
}

fn missing(info: &ModelInfo) -> MpError {
    MpError::new(
        MODEL_MISSING,
        format!(
            "{} is not cached; call ensureModel with download enabled",
            info.name
        ),
    )
}

fn size_mismatch(info: &ModelInfo, actual: u64) -> MpError {
    MpError::new(
        MODEL_CORRUPT,
        format!(
            "{} is {actual} bytes, expected {}; remove the cached file and run ensureModel again",
            info.name, info.size
        ),
    )
}

fn check_digest(digest: &str, info: &ModelInfo) -> MpResult<()> {
    if digest == info.sha256 {
        Ok(())
    } else {
        Err(MpError::new(
            MODEL_CORRUPT,
            format!(
                "{} has sha256 {digest}, expected {}; remove the cached file and run ensureModel again",
                info.name, info.sha256
            ),
        ))
    }
}

/// Returns Ok(()) if the file exists and matches the pinned hash. A cheap
/// `info.size` check rejects wrong-sized files before hashing, and a file whose
/// `(size, mtime)` stamp was verified before is not hashed again.
pub fn verify_file(path: &Path, info: &ModelInfo) -> MpResult<()> {
    let stamp = file_stamp(path)?;
    if cache_get(path, stamp) {
        return Ok(());
    }
    if stamp.len != info.size {
        return Err(size_mismatch(info, stamp.len));
    }
    let mut f =
        fs::File::open(path).map_err(|e| MpError::io(format!("open {}: {e}", path.display())))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut f, &mut hasher)
        .map_err(|e| MpError::io(format!("read {}: {e}", path.display())))?;
    check_digest(&hex(&hasher.finalize()), info)?;
    cache_put(path, stamp);
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
pub(crate) fn hex_for_test(bytes: &[u8]) -> String {
    hex(bytes)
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

/// Write to a unique `<file>.tmp.<pid>.<nanos>` then rename, so a crash never
/// leaves a half file under the real name and concurrent writers never share a
/// temp file. The verification cache entry for `path` is dropped afterwards.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> MpResult<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)
            .map_err(|e| MpError::io(format!("create {}: {e}", dir.display())))?;
    }
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp.{}.{nanos}", std::process::id()));
    let tmp = PathBuf::from(tmp);

    if let Err(e) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(MpError::io(format!("write {}: {e}", tmp.display())));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(MpError::io(format!(
            "rename {} -> {}: {e}",
            tmp.display(),
            path.display()
        )));
    }
    cache_invalidate(path);
    Ok(())
}

/// Removes the cached file (if any) and its verification-cache entry. Also
/// cleans up temp files left behind by an interrupted download.
pub fn remove_cached(models_dir: &Path, info: &ModelInfo) -> MpResult<bool> {
    let path = local_path(models_dir, info);
    cache_invalidate(&path);
    let removed = match fs::remove_file(&path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => return Err(MpError::io(format!("remove {}: {e}", path.display()))),
    };
    if let Ok(entries) = fs::read_dir(models_dir) {
        let prefix = format!("{}.tmp.", info.file);
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    Ok(removed)
}

/// Local-only resolution: cached file → Ok; missing → MODEL_MISSING; bad hash → MODEL_CORRUPT.
pub fn resolve_local(models_dir: &Path, info: &ModelInfo) -> MpResult<PathBuf> {
    let path = local_path(models_dir, info);
    if !path.exists() {
        return Err(missing(info));
    }
    verify_file(&path, info)?;
    Ok(path)
}

/// Reads the cached model in one IO pass and verifies the hash against the
/// buffer instead of reading the file twice. Unchanged files are not re-hashed.
pub fn read_verified(models_dir: &Path, info: &ModelInfo) -> MpResult<Vec<u8>> {
    let path = local_path(models_dir, info);
    if !path.exists() {
        return Err(missing(info));
    }
    // Reject a wrong-sized file before pulling it into memory.
    let before = file_stamp(&path)?;
    if before.len != info.size {
        return Err(size_mismatch(info, before.len));
    }
    let bytes =
        fs::read(&path).map_err(|e| MpError::io(format!("read {}: {e}", path.display())))?;
    // Stamp taken after the read: if the file changed mid-read, the stamp misses
    // the cache and the buffer is hashed (and rejected) instead of served stale.
    let stamp = file_stamp(&path)?;
    if cache_get(&path, stamp) {
        return Ok(bytes);
    }
    if stamp.len != info.size {
        return Err(size_mismatch(info, stamp.len));
    }
    check_digest(&hex(&Sha256::digest(&bytes)), info)?;
    cache_put(&path, stamp);
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mp-test-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn info_for(bytes: &[u8]) -> ModelInfo {
        ModelInfo {
            name: "t",
            file: "t.task",
            sha256: Box::leak(hex(&Sha256::digest(bytes)).into_boxed_str()),
            size: bytes.len() as u64,
            official_url: "",
        }
    }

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
        let dir = temp_dir("hash");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hello").unwrap();
        assert!(verify_file(&path, &info).is_ok());
        write_atomic(&path, b"world").unwrap();
        assert_eq!(verify_file(&path, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn size_precheck_rejects_wrong_length() {
        let dir = temp_dir("size");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hi").unwrap();
        let err = verify_file(&path, &info).unwrap_err();
        assert_eq!(err.code, MODEL_CORRUPT);
        assert!(err.message.contains("is 2 bytes, expected 5"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_verified_reads_and_verifies_once() {
        let dir = temp_dir("read");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        assert_eq!(read_verified(&dir, &info).unwrap_err().code, MODEL_MISSING);
        write_atomic(&path, b"hello").unwrap();
        assert_eq!(read_verified(&dir, &info).unwrap(), b"hello");
        // Second read is served from the (size, mtime) verification cache.
        assert_eq!(read_verified(&dir, &info).unwrap(), b"hello");
        write_atomic(&path, b"world").unwrap();
        assert_eq!(read_verified(&dir, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_atomic_leaves_no_tmp_and_invalidates_cache() {
        let dir = temp_dir("tmp");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hello").unwrap();
        assert!(verify_file(&path, &info).is_ok());
        write_atomic(&path, b"world").unwrap();
        // The stale "verified" entry must not survive the rewrite.
        assert_eq!(verify_file(&path, &info).unwrap_err().code, MODEL_CORRUPT);
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty(), "tmp files left behind: {leftovers:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// A same-size rewrite that restores `mtime` must not be served from the
    /// verification cache: the kernel-maintained `ctime` (Unix) / file index
    /// (Windows) still changes, so the cache misses and the digest is checked.
    #[cfg(unix)]
    #[test]
    fn same_size_rewrite_with_restored_mtime_is_rejected() {
        let dir = temp_dir("mtime");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hello").unwrap();
        assert!(verify_file(&path, &info).is_ok());
        let stamp_before = file_stamp(&path).unwrap();

        // Remember the current mtime, then poison the file in place with
        // same-length content and restore the old mtime afterwards.
        let reference = dir.join("reference");
        fs::write(&reference, b"").unwrap();
        let touch = |args: &[&str]| {
            let out = std::process::Command::new("touch")
                .args(args)
                .output()
                .expect("run touch");
            assert!(
                out.status.success(),
                "touch {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        };
        touch(&[
            "-m",
            "-r",
            path.to_str().unwrap(),
            reference.to_str().unwrap(),
        ]);
        fs::write(&path, b"world").unwrap();
        touch(&[
            "-m",
            "-r",
            reference.to_str().unwrap(),
            path.to_str().unwrap(),
        ]);

        // The stamp must have changed even though size and mtime are identical.
        assert_ne!(stamp_before, file_stamp(&path).unwrap());
        assert_eq!(verify_file(&path, &info).unwrap_err().code, MODEL_CORRUPT);
        assert_eq!(read_verified(&dir, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_cached_drops_file_and_stale_tmp() {
        let dir = temp_dir("remove");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hello").unwrap();
        let stale = dir.join("t.task.tmp.1.2");
        fs::write(&stale, b"partial").unwrap();
        assert!(remove_cached(&dir, &info).unwrap());
        assert!(!path.exists());
        assert!(!stale.exists());
        assert!(!remove_cached(&dir, &info).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_local_reports_missing_and_corrupt() {
        let dir = temp_dir("resolve");
        let info = info_for(b"hello");
        assert_eq!(resolve_local(&dir, &info).unwrap_err().code, MODEL_MISSING);
        write_atomic(&local_path(&dir, &info), b"nope").unwrap();
        assert_eq!(resolve_local(&dir, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn release_url_comes_before_official() {
        let s = sources(&MODELS[0]);
        assert!(s[0].1.starts_with(RELEASES_BASE));
        assert!(s[1].1.starts_with("https://storage.googleapis.com/"));
    }
}
