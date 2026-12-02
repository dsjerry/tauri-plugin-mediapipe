/// Everything MediaPipe-related is one line: `.plugin(tauri_plugin_mediapipe::init())`.
/// The JS side (src/main.ts) does the rest through the npm half of the plugin.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running hand-demo");
}
