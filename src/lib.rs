//! # tauri-plugin-mediapipe
//!
//! MediaPipe hand landmarks & gesture recognition for Tauri v2.
//!
//! The engine itself runs as WASM inside the WebView (see
//! `docs/adr-0001-engine-path.md`); the Rust half only owns the model cache:
//! download, SHA256 verification and on-disk storage under the app data dir.
//!
//! ```rust,ignore
//! tauri::Builder::default()
//!     .plugin(tauri_plugin_mediapipe::init())
//!     .run(tauri::generate_context!())
//!     .unwrap();
//! ```
//!
//! Permissions: `mediapipe:default` grants the local-only commands (init,
//! cache lookup/read, importing, listing and removing cached models); add
//! `mediapipe:allow-download` to let `download_model` reach the network.

mod commands;
mod error;
mod models;

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

pub use error::{MpError, MpResult};
pub use models::ModelInfo;

pub const PLUGIN_NAME: &str = "mediapipe";

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new(PLUGIN_NAME)
        .invoke_handler(tauri::generate_handler![
            commands::init,
            commands::ensure_model,
            commands::download_model,
            commands::read_model,
            commands::list_models,
            commands::remove_model,
            commands::import_model,
        ])
        .setup(|app, _| {
            app.manage(commands::ModelState::default());
            Ok(())
        })
        .build()
}
