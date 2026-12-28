#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose, Engine as _};
use rfd::FileDialog;
use std::fs;
#[cfg(target_os = "windows")]
mod windows_large_v3;

#[tauri::command]
fn save_file_with_dialog(file_name: String, data_base64: String) -> Result<bool, String> {
  let file_path = FileDialog::new().set_file_name(&file_name).save_file();

  let Some(path) = file_path else {
    return Ok(false);
  };

  let bytes = general_purpose::STANDARD
    .decode(data_base64)
    .map_err(|error| format!("Failed to decode file bytes: {error}"))?;

  fs::write(path, bytes).map_err(|error| format!("Failed to write selected file: {error}"))?;

  Ok(true)
}

fn main() {
  let builder = tauri::Builder::default();
  #[cfg(target_os = "windows")]
  let builder = builder
    .manage(windows_large_v3::LargeV3State::default())
    .invoke_handler(tauri::generate_handler![save_file_with_dialog, windows_large_v3::large_v3_select_file, windows_large_v3::large_v3_start, windows_large_v3::large_v3_stop]);
  #[cfg(not(target_os = "windows"))]
  let builder = builder.invoke_handler(tauri::generate_handler![save_file_with_dialog]);
  builder.run(tauri::generate_context!()).expect("error while running tauri application");
}
