//! Веб-поиск для облачных провайдеров. Запросы к DuckDuckGo идут из Rust: из окна их блокирует CORS.
//!
//! Команда возвращает сырой HTML выдачи, а разбор (заголовки, адреса, выдержки) делает TypeScript:
//! так при смене вёрстки DuckDuckGo чинится один файл на стороне интерфейса, а Rust не пересобирается.
//! Адрес жёстко зашит, команда не принимает URL от интерфейса и не может стать открытым прокси.

use std::time::Duration;

const SEARCH_URL: &str = "https://html.duckduckgo.com/html/";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_QUERY_CHARS: usize = 200;

/// Ищет в DuckDuckGo и возвращает HTML выдачи.
/// Ошибка это короткий код: `empty`, `timeout`, `network` или `http_<код>`.
#[tauri::command]
pub async fn web_search_html(query: String) -> Result<String, String> {
    let query: String = query.trim().chars().take(MAX_QUERY_CHARS).collect();
    if query.is_empty() {
        return Err("empty".into());
    }

    let client = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(TIMEOUT)
        .build()
        .map_err(|_| "network".to_string())?;

    let response = client
        .post(SEARCH_URL)
        .header("Accept-Language", "ru,en;q=0.8")
        .form(&[("q", query.as_str()), ("kl", "wt-wt")])
        .send()
        .await
        .map_err(|e| if e.is_timeout() { "timeout".to_string() } else { "network".to_string() })?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("http_{}", status.as_u16()));
    }

    response
        .text()
        .await
        .map_err(|e| if e.is_timeout() { "timeout".to_string() } else { "network".to_string() })
}
