mod pdf;

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#[tauri::command]
fn greet(name: &str) -> String {
    format!("¡Hola, {}! Rust te saluda.", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            greet,
            pdf::get_initial_pdf_path,
            pdf::inspect_pdf,
            pdf::read_pdf
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
