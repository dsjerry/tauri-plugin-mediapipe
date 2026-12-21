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
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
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
        official_url: "https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task",
    },
    ModelInfo {
        name: "pose_landmarker",
        file: "pose_landmarker_lite.task",
        sha256: "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a",
        size: 5_777_746,
        official_url: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
    },
    ModelInfo {
        name: "face_detector",
        file: "blaze_face_short_range.tflite",
        sha256: "b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f",
        size: 229_746,
        official_url: "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite",
    },
    ModelInfo {
        name: "face_landmarker",
        file: "face_landmarker.task",
        sha256: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
        size: 3_758_596,
        official_url: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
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

/// One memoized verification: the file state (`stamp`) plus the manifest it
/// was verified against. Binding the manifest hash/size means a future manifest
/// edit for the same file name can never reuse an older "verified" verdict.
#[derive(Clone, PartialEq, Eq, Debug)]
struct CacheEntry {
    sha256: &'static str,
    size: u64,
    stamp: Stamp,
}

/// Verification results keyed by path. An unchanged file is hashed at most
/// once per process; `write_atomic` / `remove_cached` invalidate entries.
fn verified_cache() -> &'static Mutex<HashMap<PathBuf, CacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Stats `path`; `Ok(None)` means the file does not exist (`NotFound`), so
/// callers can map that to `MP_MODEL_MISSING` without a racy `exists()` check.
fn file_stamp(path: &Path) -> MpResult<Option<Stamp>> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(stamp_of(path, &meta))),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(MpError::io(format!("stat {}: {e}", path.display()))),
    }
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

fn cache_get(path: &Path, sha256: &'static str, size: u64, stamp: Stamp) -> bool {
    let expected = CacheEntry {
        sha256,
        size,
        stamp,
    };
    verified_cache()
        .lock()
        .map(|c| c.get(path) == Some(&expected))
        .unwrap_or(false)
}

fn cache_put(path: &Path, sha256: &'static str, size: u64, stamp: Stamp) {
    if let Ok(mut c) = verified_cache().lock() {
        c.insert(
            path.to_path_buf(),
            CacheEntry {
                sha256,
                size,
                stamp,
            },
        );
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

fn import_size_mismatch(info: &ModelInfo, source: &Path, actual: u64) -> MpError {
    MpError::new(
        MODEL_CORRUPT,
        format!(
            "import source {} is {actual} bytes, expected {} for {}; copy the matching model file",
            source.display(),
            info.size,
            info.name
        ),
    )
}

fn import_digest_mismatch(info: &ModelInfo, source: &Path, digest: &str) -> MpError {
    MpError::new(
        MODEL_CORRUPT,
        format!(
            "import source {} has sha256 {digest}, expected {} for {}; copy the matching model file",
            source.display(),
            info.sha256,
            info.name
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
    let stamp = file_stamp(path)?.ok_or_else(|| missing(info))?;
    if cache_get(path, info.sha256, info.size, stamp) {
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
    cache_put(path, info.sha256, info.size, stamp);
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    out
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

#[derive(Debug)]
pub struct DownloadOutcome {
    pub bytes: Vec<u8>,
    pub source: &'static str,
}

/// Transient failures (connect/read errors, HTTP 5xx) are retried once; a 4xx
/// or a checksum mismatch is final for that source.
const MAX_ATTEMPTS: usize = 2;
const RETRY_BACKOFF: Duration = Duration::from_millis(300);
/// Extra bytes tolerated in a declared `Content-Length` before rejecting a
/// source outright. The body itself is still capped at the manifest size.
const MAX_SIZE_SLACK: u64 = 64 * 1024;
/// Minimum wall-clock budget for one source, independent of manifest size.
/// Generous enough for slow mobile networks: an 8 MB model gets 180 s.
const DOWNLOAD_FLOOR_SECS: u64 = 180;
/// Sustained throughput assumed when scaling the budget for large files.
const DOWNLOAD_BYTES_PER_SEC: u64 = 128 * 1024;

struct FetchFailure {
    message: String,
    retryable: bool,
}

impl FetchFailure {
    fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
        }
    }

    fn transient(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: true,
        }
    }
}

/// Overall deadline for one source, scaled from the expected file size with a
/// 180 s floor (at least 128 KiB/s), so a trickling server cannot hold a worker
/// forever while a slow mobile link still has room to finish.
fn download_timeout(size: u64) -> Duration {
    Duration::from_secs(DOWNLOAD_FLOOR_SECS.max(size / DOWNLOAD_BYTES_PER_SEC + 1))
}

/// True when a transport error should be reported as a download timeout.
///
/// ureq passes through the platform error text: Unix says "timed out" while
/// Windows may surface a bare `os error 10060` (WSAETIMEDOUT) without the word
/// "timeout". We therefore also treat the deadline being reached as a timeout
/// and inspect the underlying `io::ErrorKind`.
fn is_timeout_error(err: &ureq::Error, elapsed: Duration, remaining: Duration) -> bool {
    if elapsed >= remaining {
        return true;
    }
    let ureq::Error::Transport(transport) = err else {
        return false;
    };
    let mut source = std::error::Error::source(transport);
    while let Some(e) = source {
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            if matches!(io.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) {
                return true;
            }
            // WSAETIMEDOUT (10060) / WSAEWOULDBLOCK (10035) on Windows.
            if matches!(io.raw_os_error(), Some(10060) | Some(10035)) {
                return true;
            }
        }
        source = e.source();
    }
    let text = transport.to_string().to_ascii_lowercase();
    text.contains("timed out")
        || text.contains("timeout")
        || text.contains("too slow")
        || text.contains("os error 10060")
        || text.contains("os error 10035")
}

/// Uniform, platform-independent timeout failure (transient, still bounded by
/// the shared deadline in the retry loop).
fn timeout_failure(url: &str) -> FetchFailure {
    FetchFailure::transient(format!("{url}: download timed out"))
}

/// Downloads with progress callbacks `(received, total)`. Tries each source in
/// turn; every source's failure reason is aggregated into the final error.
pub fn download(
    info: &ModelInfo,
    on_progress: impl FnMut(u64, u64) + Send,
) -> MpResult<DownloadOutcome> {
    download_with_sources(info, &sources(info), on_progress)
}

/// Download driver with injectable source list (used by tests).
fn download_with_sources(
    info: &ModelInfo,
    srcs: &[(&'static str, String)],
    mut on_progress: impl FnMut(u64, u64),
) -> MpResult<DownloadOutcome> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent("tauri-plugin-mediapipe")
        .build();

    let mut failures: Vec<String> = Vec::new();
    for (source, url) in srcs {
        // One overall budget per source, shared across retries.
        let deadline = Instant::now() + download_timeout(info.size);
        let mut failure: Option<FetchFailure> = None;
        for attempt in 0..MAX_ATTEMPTS {
            match fetch(&agent, url, info.size, deadline, &mut on_progress) {
                Ok(bytes) => {
                    let digest = hex(&Sha256::digest(&bytes));
                    if digest != info.sha256 {
                        failure = Some(FetchFailure::permanent(format!(
                            "{url}: sha256 {digest} does not match manifest"
                        )));
                        break;
                    }
                    return Ok(DownloadOutcome { bytes, source });
                }
                Err(e) => {
                    let retryable = e.retryable;
                    failure = Some(e);
                    if !retryable || attempt + 1 >= MAX_ATTEMPTS {
                        break;
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    std::thread::sleep(RETRY_BACKOFF.min(remaining));
                }
            }
        }
        let reason = failure
            .map(|f| f.message)
            .unwrap_or_else(|| format!("{url}: download failed"));
        failures.push(format!("{source}: {reason}"));
    }

    Err(MpError::new(MODEL_DOWNLOAD_FAILED, failures.join("; ")))
}

/// Fetches one URL with a hard size cap and a wall-clock deadline. Never
/// preallocates more than the manifest size, even if the server announces a
/// larger `Content-Length`.
fn fetch(
    agent: &ureq::Agent,
    url: &str,
    max_size: u64,
    deadline: Instant,
    on_progress: &mut impl FnMut(u64, u64),
) -> Result<Vec<u8>, FetchFailure> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(timeout_failure(url));
    }
    let started = Instant::now();
    let resp = match agent.get(url).timeout(remaining).call() {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => {
            let err = if (500..600).contains(&code) {
                FetchFailure::transient(format!("{url}: HTTP {code}"))
            } else {
                FetchFailure::permanent(format!("{url}: HTTP {code}"))
            };
            return Err(err);
        }
        Err(e) => {
            let elapsed = started.elapsed();
            if Instant::now() >= deadline || is_timeout_error(&e, elapsed, remaining) {
                return Err(timeout_failure(url));
            }
            return Err(FetchFailure::transient(format!("{url}: {e}")));
        }
    };
    let total = resp
        .header("Content-Length")
        .and_then(|v| v.trim().parse::<u64>().ok());
    if let Some(len) = total {
        if len > max_size.saturating_add(MAX_SIZE_SLACK) {
            return Err(FetchFailure::permanent(format!(
                "{url}: response Content-Length {len} exceeds limit of {max_size} bytes"
            )));
        }
    }
    let capacity = total.unwrap_or(max_size).min(max_size) as usize;
    let mut reader = resp.into_reader();
    let mut buf = vec![0u8; 256 * 1024];
    let mut out = Vec::with_capacity(capacity);
    let mut received = 0u64;
    loop {
        if Instant::now() >= deadline {
            return Err(FetchFailure::transient(format!(
                "{url}: download timed out after {received} bytes"
            )));
        }
        let n = reader.read(&mut buf).map_err(|e| {
            if e.kind() == ErrorKind::TimedOut
                || Instant::now() >= deadline
                || matches!(e.raw_os_error(), Some(10060) | Some(10035))
            {
                timeout_failure(url)
            } else {
                FetchFailure::transient(format!("{url}: read {e}"))
            }
        })?;
        if n == 0 {
            break;
        }
        received += n as u64;
        if received > max_size {
            return Err(FetchFailure::permanent(format!(
                "{url}: response exceeds limit of {max_size} bytes"
            )));
        }
        out.extend_from_slice(&buf[..n]);
        on_progress(received, total.unwrap_or(0));
    }
    Ok(out)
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

/// Temp files younger than this may belong to an in-flight download and are
/// left alone by cache cleanup.
const STALE_TMP_AGE: Duration = Duration::from_secs(60 * 60);

fn is_stale_tmp(path: &Path, now: SystemTime) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    match now.duration_since(modified) {
        Ok(age) => age >= STALE_TMP_AGE,
        // A modification time in the future is not something to delete.
        Err(_) => false,
    }
}

/// Removes the cached file (if any) and its verification-cache entry. Also
/// cleans up old temp files left behind by an interrupted download; fresh temp
/// files may belong to a concurrent writer and are preserved.
pub fn remove_cached(models_dir: &Path, info: &ModelInfo) -> MpResult<bool> {
    let path = local_path(models_dir, info);
    cache_invalidate(&path);
    let removed = match fs::remove_file(&path) {
        Ok(()) => true,
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(e) => return Err(MpError::io(format!("remove {}: {e}", path.display()))),
    };
    if let Ok(entries) = fs::read_dir(models_dir) {
        let prefix = format!("{}.tmp.", info.file);
        let now = SystemTime::now();
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let candidate = entry.path();
                if is_stale_tmp(&candidate, now) {
                    let _ = fs::remove_file(candidate);
                }
            }
        }
    }
    Ok(removed)
}

/// Imports a locally bundled model file into the cache after verifying its
/// size and SHA256 against the manifest. Nothing is written unless both checks
/// pass, and a previously cached valid file is left untouched on failure.
pub fn import_into(models_dir: &Path, info: &ModelInfo, source: &Path) -> MpResult<PathBuf> {
    let meta = fs::metadata(source)
        .map_err(|e| MpError::io(format!("read import source {}: {e}", source.display())))?;
    if meta.len() != info.size {
        return Err(import_size_mismatch(info, source, meta.len()));
    }
    let bytes = fs::read(source)
        .map_err(|e| MpError::io(format!("read import source {}: {e}", source.display())))?;
    if bytes.len() as u64 != info.size {
        return Err(import_size_mismatch(info, source, bytes.len() as u64));
    }
    let digest = hex(&Sha256::digest(&bytes));
    if digest != info.sha256 {
        return Err(import_digest_mismatch(info, source, &digest));
    }
    let path = local_path(models_dir, info);
    write_atomic(&path, &bytes)?;
    Ok(path)
}

/// Local-only resolution: cached file → Ok; missing → MODEL_MISSING; bad hash → MODEL_CORRUPT.
pub fn resolve_local(models_dir: &Path, info: &ModelInfo) -> MpResult<PathBuf> {
    let path = local_path(models_dir, info);
    verify_file(&path, info)?;
    Ok(path)
}

/// Reads the cached model in one IO pass and verifies the hash against the
/// buffer instead of reading the file twice. Unchanged files are not re-hashed.
pub fn read_verified(models_dir: &Path, info: &ModelInfo) -> MpResult<Vec<u8>> {
    let path = local_path(models_dir, info);
    read_verified_at(&path, info)
}

fn read_verified_at(path: &Path, info: &ModelInfo) -> MpResult<Vec<u8>> {
    read_verified_impl(path, info, &mut |p| fs::read(p), &mut |p| file_stamp(p))
}

/// Core of `read_verified` with injectable read/stat for deterministic tests.
///
/// The buffer is only considered verified for the on-disk state when the stamp
/// taken before the read equals the stamp taken after it. If the file changed
/// mid-read we retry once; a second change returns `MP_IO` and caches nothing,
/// so an unverified replacement is never recorded as verified.
fn read_verified_impl(
    path: &Path,
    info: &ModelInfo,
    read: &mut dyn FnMut(&Path) -> std::io::Result<Vec<u8>>,
    stamp: &mut dyn FnMut(&Path) -> MpResult<Option<Stamp>>,
) -> MpResult<Vec<u8>> {
    const MAX_READ_ATTEMPTS: usize = 2;
    for attempt in 0..MAX_READ_ATTEMPTS {
        let before = stamp(path)?.ok_or_else(|| missing(info))?;
        if before.len != info.size {
            return Err(size_mismatch(info, before.len));
        }
        let bytes = match read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == ErrorKind::NotFound => return Err(missing(info)),
            Err(e) => {
                return Err(MpError::io(format!("read {}: {e}", path.display())));
            }
        };
        let after = match stamp(path)? {
            Some(s) => s,
            None => {
                if attempt + 1 < MAX_READ_ATTEMPTS {
                    continue;
                }
                return Err(MpError::io(format!(
                    "{} disappeared while it was being read",
                    path.display()
                )));
            }
        };
        if after != before {
            if attempt + 1 < MAX_READ_ATTEMPTS {
                continue;
            }
            return Err(MpError::io(format!(
                "{} changed while it was being read; refusing to trust the buffer",
                path.display()
            )));
        }
        if after.len != info.size {
            return Err(size_mismatch(info, after.len));
        }
        if cache_get(path, info.sha256, info.size, after) {
            return Ok(bytes);
        }
        check_digest(&hex(&Sha256::digest(&bytes)), info)?;
        cache_put(path, info.sha256, info.size, after);
        return Ok(bytes);
    }
    unreachable!("loop always returns on the final attempt")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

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
        assert_eq!(
            find("pose_landmarker").unwrap().file,
            "pose_landmarker_lite.task"
        );
        assert_eq!(
            find("face_detector").unwrap().file,
            "blaze_face_short_range.tflite"
        );
        assert_eq!(
            find("face_landmarker").unwrap().file,
            "face_landmarker.task"
        );
        assert!(find("nope").unwrap_err().code == UNKNOWN_MODEL);
    }

    #[test]
    fn manifest_names_and_files_are_unique() {
        let mut names: Vec<&str> = known_names();
        assert_eq!(
            names,
            vec![
                "hand_landmarker",
                "gesture_recognizer",
                "pose_landmarker",
                "face_detector",
                "face_landmarker",
            ]
        );
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), MODELS.len());

        let mut files: Vec<&str> = MODELS.iter().map(|m| m.file).collect();
        files.sort_unstable();
        files.dedup();
        assert_eq!(files.len(), MODELS.len());
    }

    #[test]
    fn official_urls_are_version_pinned() {
        for info in MODELS {
            assert!(
                info.official_url
                    .starts_with("https://storage.googleapis.com/mediapipe-models/"),
                "{}: {}",
                info.name,
                info.official_url
            );
            assert!(
                !info.official_url.contains("/latest/"),
                "{} must pin a version instead of /latest/: {}",
                info.name,
                info.official_url
            );
            assert!(
                info.official_url.contains("/float16/1/"),
                "{} should pin the float16/1 bucket path: {}",
                info.name,
                info.official_url
            );
        }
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
        let stamp_before = file_stamp(&path).unwrap().unwrap();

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
        assert_ne!(stamp_before, file_stamp(&path).unwrap().unwrap());
        assert_eq!(verify_file(&path, &info).unwrap_err().code, MODEL_CORRUPT);
        assert_eq!(read_verified(&dir, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    fn age_file(path: &Path, age: Duration) {
        let f = fs::File::options().write(true).open(path).unwrap();
        f.set_modified(SystemTime::now() - age).unwrap();
    }

    #[test]
    fn remove_cached_drops_file_and_only_stale_tmp() {
        let dir = temp_dir("remove");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        write_atomic(&path, b"hello").unwrap();
        let stale = dir.join("t.task.tmp.1.2");
        fs::write(&stale, b"partial").unwrap();
        age_file(&stale, Duration::from_secs(2 * 60 * 60));
        let fresh = dir.join("t.task.tmp.3.4");
        fs::write(&fresh, b"in-flight").unwrap();
        // An unrelated model's temp file is never touched.
        let other = dir.join("other.task.tmp.5.6");
        fs::write(&other, b"other").unwrap();
        age_file(&other, Duration::from_secs(2 * 60 * 60));

        assert!(remove_cached(&dir, &info).unwrap());
        assert!(!path.exists());
        assert!(!stale.exists(), "stale tmp should be removed");
        assert!(fresh.exists(), "fresh tmp may be in flight and must stay");
        assert!(other.exists(), "other model tmp must stay");
        assert!(!remove_cached(&dir, &info).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verification_cache_is_bound_to_manifest() {
        let dir = temp_dir("manifest");
        let info_a = info_for(b"hello");
        let path = local_path(&dir, &info_a);
        write_atomic(&path, b"hello").unwrap();
        assert!(verify_file(&path, &info_a).is_ok());

        // Same path and identical file stamp, but a different pinned hash/size
        // must not reuse the previous verification verdict.
        let info_b = info_for(b"world");
        assert_eq!(info_a.file, info_b.file);
        assert_ne!(info_a.sha256, info_b.sha256);
        assert_eq!(verify_file(&path, &info_b).unwrap_err().code, MODEL_CORRUPT);

        let info_c = ModelInfo { size: 4, ..info_b };
        assert_eq!(verify_file(&path, &info_c).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_verified_stamp_change_retries_once_and_caches_nothing() {
        let dir = temp_dir("toctou");
        let info = info_for(b"hello");
        let path = local_path(&dir, &info);
        fs::write(&path, b"hello").unwrap();
        let real_stamp = file_stamp(&path).unwrap().unwrap();
        let mut other = real_stamp;
        other.len = real_stamp.len;
        other.mtime = real_stamp.mtime.wrapping_add(1);

        // Every read sees a different stamp after the read: the retry also
        // mismatches, so we get MP_IO and nothing is cached.
        let mut calls = 0u32;
        let mut stamp_fn = |_: &Path| -> MpResult<Option<Stamp>> {
            calls += 1;
            Ok(Some(if calls % 2 == 1 { real_stamp } else { other }))
        };
        let mut read = |_: &Path| Ok(b"hello".to_vec());
        let err = read_verified_impl(&path, &info, &mut read, &mut stamp_fn).unwrap_err();
        assert_eq!(err.code, crate::error::IO);
        assert!(!cache_get(&path, info.sha256, info.size, real_stamp));
        assert!(!cache_get(&path, info.sha256, info.size, other));

        // Stamp changes once (before != after), then is stable on the retry:
        // succeeds and caches under the stable stamp.
        let mut seq = [real_stamp, other, other, other].into_iter();
        let mut stamp_fn = |_: &Path| -> MpResult<Option<Stamp>> { Ok(seq.next()) };
        let got = read_verified_impl(&path, &info, &mut read, &mut stamp_fn).unwrap();
        assert_eq!(got, b"hello");
        assert!(cache_get(&path, info.sha256, info.size, other));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_verified_missing_and_corrupt_without_exists_check() {
        let dir = temp_dir("read-race");
        let info = info_for(b"hello");
        assert_eq!(read_verified(&dir, &info).unwrap_err().code, MODEL_MISSING);
        fs::write(local_path(&dir, &info), b"world").unwrap();
        assert_eq!(read_verified(&dir, &info).unwrap_err().code, MODEL_CORRUPT);
        let _ = fs::remove_dir_all(&dir);
    }

    // ---- local HTTP test server -------------------------------------------

    /// Minimal HTTP/1.1 test server. `handler(request_index, request_text)`
    /// returns the raw response bytes; the `request_index` is 0-based across
    /// connections so retry/fallback counts can be asserted.
    struct TestServer {
        addr: std::net::SocketAddr,
        requests: Arc<AtomicUsize>,
    }

    impl TestServer {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(usize, &str) -> Vec<u8> + Send + Sync + 'static,
        {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let requests = Arc::new(AtomicUsize::new(0));
            let counter = requests.clone();
            let handler = Arc::new(handler);
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { continue };
                    let index = counter.fetch_add(1, Ordering::SeqCst);
                    let handler = handler.clone();
                    std::thread::spawn(move || {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                        let mut req = Vec::new();
                        let mut buf = [0u8; 1024];
                        while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                            match stream.read(&mut buf) {
                                Ok(0) | Err(_) => break,
                                Ok(n) => req.extend_from_slice(&buf[..n]),
                            }
                        }
                        let text = String::from_utf8_lossy(&req).into_owned();
                        let response = handler(index, &text);
                        use std::io::Write;
                        let _ = stream.write_all(&response);
                        let _ = stream.flush();
                    });
                }
            });
            Self { addr, requests }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{}", self.addr, path)
        }

        fn request_count(&self) -> usize {
            self.requests.load(Ordering::SeqCst)
        }
    }

    fn http_ok(body: &[u8]) -> Vec<u8> {
        let mut r = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        r.extend_from_slice(body);
        r
    }

    fn http_status(code: u16, reason: &str) -> Vec<u8> {
        format!("HTTP/1.1 {code} {reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .into_bytes()
    }

    #[test]
    fn download_verifies_hash_and_reports_progress() {
        let body = b"hello world";
        let server = TestServer::start(move |_, _| http_ok(b"hello world"));
        let info = info_for(body);
        let srcs = vec![("release", server.url("/model"))];
        let mut progress = Vec::new();
        let out = download_with_sources(&info, &srcs, |r, t| progress.push((r, t))).unwrap();
        assert_eq!(out.bytes, body);
        assert_eq!(out.source, "release");
        assert_eq!(server.request_count(), 1);
        assert_eq!(
            progress.last().copied(),
            Some((body.len() as u64, body.len() as u64))
        );
    }

    #[test]
    fn download_rejects_oversized_content_length() {
        // Announce a huge length but send no body: must be rejected before
        // allocating/reading anything.
        let resp =
            b"HTTP/1.1 200 OK\r\nContent-Length: 999999999\r\nConnection: close\r\n\r\n".to_vec();
        let server = TestServer::start(move |_, _| resp.clone());
        let info = info_for(b"hello");
        let srcs = vec![("release", server.url("/model"))];
        let err = download_with_sources(&info, &srcs, |_, _| {}).unwrap_err();
        assert_eq!(err.code, MODEL_DOWNLOAD_FAILED);
        assert!(err.message.contains("Content-Length"), "{}", err.message);
        assert_eq!(server.request_count(), 1, "oversize is not retried");
    }

    #[test]
    fn download_rejects_oversized_body() {
        // Content-Length is within slack (so accepted up front), but the body
        // exceeds the manifest size and must abort mid-read.
        let body = vec![b'x'; 128];
        let server = TestServer::start(move |_, _| http_ok(&body));
        let info = info_for(b"hello");
        let srcs = vec![("release", server.url("/model"))];
        let err = download_with_sources(&info, &srcs, |_, _| {}).unwrap_err();
        assert_eq!(err.code, MODEL_DOWNLOAD_FAILED);
        assert!(err.message.contains("exceeds limit"), "{}", err.message);
    }

    #[test]
    fn download_falls_back_to_official_after_404() {
        let server_404 = TestServer::start(|_, _| http_status(404, "Not Found"));
        let server_ok = TestServer::start(|_, _| http_ok(b"hello"));
        let info = info_for(b"hello");
        let srcs = vec![
            ("release", server_404.url("/model")),
            ("official", server_ok.url("/model")),
        ];
        let out = download_with_sources(&info, &srcs, |_, _| {}).unwrap();
        assert_eq!(out.source, "official");
        assert_eq!(out.bytes, b"hello");
        assert_eq!(server_404.request_count(), 1, "404 must not be retried");
        assert_eq!(server_ok.request_count(), 1);
    }

    #[test]
    fn download_falls_back_to_official_after_sha_mismatch() {
        let server_bad = TestServer::start(|_, _| http_ok(b"world"));
        let server_ok = TestServer::start(|_, _| http_ok(b"hello"));
        let info = info_for(b"hello");
        let srcs = vec![
            ("release", server_bad.url("/model")),
            ("official", server_ok.url("/model")),
        ];
        let out = download_with_sources(&info, &srcs, |_, _| {}).unwrap();
        assert_eq!(out.source, "official");
        assert_eq!(out.bytes, b"hello");
        assert_eq!(
            server_bad.request_count(),
            1,
            "checksum mismatch is not retried"
        );
    }

    #[test]
    fn download_aggregates_all_source_failures() {
        let server_404 = TestServer::start(|_, _| http_status(404, "Not Found"));
        let server_500 = TestServer::start(|_, _| http_status(500, "Internal Server Error"));
        let info = info_for(b"hello");
        let srcs = vec![
            ("release", server_404.url("/model")),
            ("official", server_500.url("/model")),
        ];
        let err = download_with_sources(&info, &srcs, |_, _| {}).unwrap_err();
        assert_eq!(err.code, MODEL_DOWNLOAD_FAILED);
        assert!(err.message.contains("release:"), "{}", err.message);
        assert!(err.message.contains("official:"), "{}", err.message);
        assert!(err.message.contains("404"), "{}", err.message);
        assert!(err.message.contains("500"), "{}", err.message);
        assert!(err.message.contains("; "), "{}", err.message);
        assert_eq!(server_500.request_count(), 2, "5xx gets one retry");
    }

    #[test]
    fn download_retries_5xx_then_succeeds() {
        let server = TestServer::start(|i, _| {
            if i == 0 {
                http_status(503, "Service Unavailable")
            } else {
                http_ok(b"hello")
            }
        });
        let info = info_for(b"hello");
        let srcs = vec![("release", server.url("/model"))];
        let out = download_with_sources(&info, &srcs, |_, _| {}).unwrap();
        assert_eq!(out.source, "release");
        assert_eq!(out.bytes, b"hello");
        assert_eq!(server.request_count(), 2);
    }

    #[test]
    fn fetch_enforces_overall_deadline() {
        // Deterministic local scenario: the server accepts the connection but
        // stalls for 1.5 s, while the caller only grants a 100 ms deadline.
        // The error must be the uniform timeout message regardless of the OS
        // specific transport wording (Windows reports `os error 10060`), and
        // must return well before the server responds.
        let server = TestServer::start(|_, _| {
            std::thread::sleep(Duration::from_millis(1500));
            http_ok(b"hello")
        });
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(2))
            .timeout_read(Duration::from_secs(2))
            .build();
        let url = server.url("/slow");
        let started = Instant::now();
        let err = fetch(
            &agent,
            &url,
            5,
            Instant::now() + Duration::from_millis(100),
            &mut |_, _| {},
        )
        .unwrap_err();
        let elapsed = started.elapsed();
        assert!(
            err.message.contains("timed out"),
            "unexpected error: {}",
            err.message
        );
        assert!(err.retryable, "timeouts must stay retryable");
        assert!(
            elapsed < Duration::from_secs(1),
            "deadline not enforced, took {elapsed:?}"
        );
    }

    #[test]
    fn download_timeout_scales_with_size_and_respects_floor() {
        let floor = Duration::from_secs(DOWNLOAD_FLOOR_SECS);
        assert_eq!(DOWNLOAD_FLOOR_SECS, 180);
        assert_eq!(download_timeout(0), floor);
        assert_eq!(download_timeout(229_746), floor);
        // An 8 MB model fits inside the floor.
        assert_eq!(download_timeout(8_373_440), floor);
        // Large files scale at >= 128 KiB/s above the floor.
        let big = download_timeout(30 * 1024 * 1024);
        assert_eq!(
            big,
            Duration::from_secs(30 * 1024 * 1024 / (128 * 1024) + 1)
        );
        assert!(big >= Duration::from_secs(240));
        // Monotonic non-decreasing with size.
        let sizes = [
            0u64,
            1,
            229_746,
            3_758_596,
            8_373_440,
            30_000_000,
            100_000_000,
        ];
        let mut prev = Duration::ZERO;
        for size in sizes {
            let t = download_timeout(size);
            assert!(t >= prev, "size {size}: {t:?} < {prev:?}");
            assert!(t >= floor);
            prev = t;
        }
    }

    #[test]
    fn hex_matches_known_vectors() {
        assert_eq!(hex(&[]), "");
        assert_eq!(hex(&[0x00, 0x0f, 0x10, 0xff]), "000f10ff");
    }

    #[test]
    fn import_into_verifies_and_caches_source() {
        let dir = temp_dir("import");
        let src_dir = temp_dir("import-src");
        let info = info_for(b"hello");
        let source = src_dir.join("bundled.task");
        fs::write(&source, b"hello").unwrap();

        let path = import_into(&dir, &info, &source).unwrap();
        assert_eq!(path, local_path(&dir, &info));
        assert_eq!(fs::read(&path).unwrap(), b"hello");
        assert!(verify_file(&path, &info).is_ok());
        assert_eq!(read_verified(&dir, &info).unwrap(), b"hello");
        let stamp = file_stamp(&path).unwrap().unwrap();
        assert!(cache_get(&path, info.sha256, info.size, stamp));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn import_into_rejects_wrong_size_without_touching_cache() {
        let dir = temp_dir("import-size");
        let src_dir = temp_dir("import-size-src");
        let info = info_for(b"hello");
        let source = src_dir.join("short.task");
        fs::write(&source, b"hi").unwrap();

        let err = import_into(&dir, &info, &source).unwrap_err();
        assert_eq!(err.code, MODEL_CORRUPT);
        assert!(err.message.contains("import source"), "{}", err.message);
        assert!(err.message.contains("short.task"), "{}", err.message);
        assert!(!local_path(&dir, &info).exists());
        assert_eq!(resolve_local(&dir, &info).unwrap_err().code, MODEL_MISSING);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn import_into_rejects_wrong_hash_without_touching_existing_cache() {
        let dir = temp_dir("import-hash");
        let src_dir = temp_dir("import-hash-src");
        let info = info_for(b"hello");
        let source = src_dir.join("bad.task");
        fs::write(&source, b"world").unwrap();

        // A fresh cache stays empty after a failed import.
        let err = import_into(&dir, &info, &source).unwrap_err();
        assert_eq!(err.code, MODEL_CORRUPT);
        assert!(err.message.contains("import source"), "{}", err.message);
        assert!(err.message.contains("sha256"), "{}", err.message);
        assert!(!local_path(&dir, &info).exists());

        // An existing verified cache is not overwritten by a failed import.
        let cached = local_path(&dir, &info);
        write_atomic(&cached, b"hello").unwrap();
        let err = import_into(&dir, &info, &source).unwrap_err();
        assert_eq!(err.code, MODEL_CORRUPT);
        assert_eq!(fs::read(&cached).unwrap(), b"hello");
        assert!(verify_file(&cached, &info).is_ok());
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&src_dir);
    }

    #[test]
    fn import_into_reports_missing_source_as_io() {
        let dir = temp_dir("import-missing");
        let info = info_for(b"hello");
        let source = dir.join("does-not-exist.task");

        let err = import_into(&dir, &info, &source).unwrap_err();
        assert_eq!(err.code, crate::error::IO);
        assert!(err.message.contains("import source"), "{}", err.message);
        assert!(!local_path(&dir, &info).exists());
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
