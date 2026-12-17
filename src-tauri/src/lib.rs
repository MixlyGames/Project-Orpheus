use tauri::Manager;

mod browser;
mod platforms;
mod seat;
mod web;
mod fs_tools;
mod gigachat;

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// Включает или выключает пета на рабочем столе. Выключенный пет не прячется, а закрывается целиком:
/// скрытый WebView всё равно держит память. При включении окно создаётся заново по описанию «pet»
/// из tauri.conf.json (там у него `"create": false`, чтобы при старте его не создавать без спроса).
/// Команда async: на Windows синхронная команда, создающая окно, вешает приложение.
#[tauri::command]
async fn pet_set(app: tauri::AppHandle, on: bool) -> Result<(), String> {
    let existing = app.get_webview_window("pet");
    if on {
        if existing.is_some() {
            return Ok(());
        }
        let config = app
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "pet")
            .cloned()
            .ok_or("В tauri.conf.json нет описания окна «pet».")?;
        tauri::WebviewWindowBuilder::from_config(&app, &config)
            .map_err(|e| e.to_string())?
            .build()
            .map_err(|e| e.to_string())?;
    } else if let Some(window) = existing {
        seat::imp::seat_watch(app.clone(), 0); // перестать следить за окном, на котором она сидела
        window.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(browser::Browser::default())
        .manage(gigachat::GigaRequests::default())
        .on_window_event(|window, event| {
            // Пет Орфеи живёт в отдельном окне поверх остальных. Если закрыли главное окно, завершаем
            // приложение целиком, иначе пет остался бы на экране без интерфейса.
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if window.label() == "main" {
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            gigachat::gigachat_start,
            gigachat::gigachat_abort,
            pet_set,
            platforms::list_ledges,
            seat::imp::seat_watch,
            seat::imp::clip_cursor,
            web::web_search_html,
            browser::browser_call,
            browser::browser_stop,
            browser::browser_set_channel,
            fs_tools::create_file,
            fs_tools::read_file,
            fs_tools::list_files,
            fs_tools::execute_command
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
