use tauri::{Manager, PhysicalPosition, PhysicalSize};

mod media;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
fn resize_island(window: tauri::WebviewWindow, width: u32, height: u32) {
    let _ = window.set_size(PhysicalSize::new(width, height));

    if let Ok(Some(monitor)) = window.current_monitor() {
        let screen = monitor.size();
        let scale = monitor.scale_factor();

        let screen_w = screen.width as f64 / scale;
        let win_w = width as f64 / scale;
        let x = ((screen_w - win_w) / 2.0).max(0.0);

        let _ = window.set_position(PhysicalPosition::new(
            (x * scale) as i32,
            0,
        ));
    }
}

#[tauri::command]
fn set_ignore_cursor(window: tauri::WebviewWindow, ignore: bool) {
    let _ = window.set_ignore_cursor_events(ignore);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            if let Some(window) = app.get_webview_window("island") {
                if let Ok(Some(monitor)) = window.current_monitor() {
                    let screen = monitor.size();
                    let scale = monitor.scale_factor();
                    let win = window.outer_size().unwrap_or_default();

                    let screen_w = screen.width as f64 / scale;
                    let win_w = win.width as f64 / scale;
                    let x = ((screen_w - win_w) / 2.0).max(0.0);

                    let _ = window.set_position(PhysicalPosition::new(
                        (x * scale) as i32,
                        0,
                    ));
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            resize_island,
            set_ignore_cursor,

            media::get_media_state,
            media::media_control,
            media::media_seek,

            media::get_master_volume,
            media::set_master_volume
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}