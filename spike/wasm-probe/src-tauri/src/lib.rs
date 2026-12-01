use std::sync::mpsc;

#[tauri::command]
fn report(json: String) {
    // 回传到 stdout，并让主进程退出
    println!("REPORT: {json}");
    std::process::exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (tx, rx) = mpsc::channel::<()>();
    let _ = tx; // 保留句柄；退出走 std::process::exit
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![report])
        .setup(|_app| Ok(()))
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
    let _ = rx;
}
