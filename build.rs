const COMMANDS: &[&str] = &[
    "init",
    "ensure_model",
    "download_model",
    "read_model",
    "list_models",
    "remove_model",
    "import_model",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
