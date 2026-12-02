//! Error type shared by every command. Serializes to `{ code, message }` so the
//! guest-js side can branch on the stable `MP_*` code without parsing text.

use serde::Serialize;

pub const NOT_INITIALIZED: &str = "MP_NOT_INITIALIZED";
pub const MODEL_MISSING: &str = "MP_MODEL_MISSING";
pub const MODEL_CORRUPT: &str = "MP_MODEL_CORRUPT";
pub const MODEL_DOWNLOAD_FAILED: &str = "MP_MODEL_DOWNLOAD_FAILED";
pub const UNKNOWN_MODEL: &str = "MP_UNKNOWN_MODEL";
pub const IO: &str = "MP_IO";

#[derive(Debug, Serialize)]
pub struct MpError {
    pub code: &'static str,
    pub message: String,
}

impl MpError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(IO, message)
    }
}

impl std::fmt::Display for MpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for MpError {}

pub type MpResult<T> = Result<T, MpError>;
