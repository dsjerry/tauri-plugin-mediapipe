const COMMANDS: &[&str] = &["init", "ensure_model", "download_model", "read_model"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
