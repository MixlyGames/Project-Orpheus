//! HTTP-мост для GigaChat. Серверы Сбера используют сертификаты НУЦ Минцифры, которым WebView не
//! доверяет. Корневой сертификат добавляется только этому клиенту и только для хостов из списка:
//! в систему ничего не устанавливается, проверка TLS не отключается.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::State;
use tauri::async_runtime::JoinHandle;
use tauri::ipc::Channel;

const ALLOWED_HOSTS: [&str; 3] = ["ngw.devices.sberbank.ru", "gigachat.devices.sberbank.ru", "api.giga.chat"];

const ROOT_CA: &[u8] = include_bytes!("../certs/russian_trusted_root_ca.pem");

/// Идущие запросы, чтобы их можно было отменить.
#[derive(Default)]
pub struct GigaRequests(Arc<Mutex<HashMap<String, JoinHandle<()>>>>);

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum GigaEvent {
    Head { status: u16 },
    Chunk { bytes: Vec<u8> },
    End,
    Error { message: String },
}

async fn run(request: reqwest::RequestBuilder, channel: &Channel<GigaEvent>) -> Result<(), String> {
    // {:?} сохраняет причину (например, ошибку сертификата).
    let mut res = request.send().await.map_err(|e| format!("{e:?}"))?;
    let head = GigaEvent::Head { status: res.status().as_u16() };
    channel.send(head).map_err(|e| e.to_string())?;
    while let Some(chunk) = res.chunk().await.map_err(|e| format!("{e:?}"))? {
        channel.send(GigaEvent::Chunk { bytes: chunk.to_vec() }).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn gigachat_start(
    state: State<'_, GigaRequests>,
    id: String,
    url: String,
    headers: HashMap<String, String>,
    body: String,
    channel: Channel<GigaEvent>,
) -> Result<(), String> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| e.to_string())?;
    let host = parsed.host_str().unwrap_or_default();
    if parsed.scheme() != "https" || !ALLOWED_HOSTS.contains(&host) {
        return Err(format!("Адрес {url} не относится к GigaChat."));
    }

    let cert = reqwest::Certificate::from_pem(ROOT_CA).map_err(|e| e.to_string())?;
    let client = reqwest::Client::builder()
        .add_root_certificate(cert)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    let mut request = client.post(parsed).body(body);
    for (name, value) in headers {
        request = request.header(name, value);
    }

    let map = state.0.clone();
    let done_map = map.clone();
    let done_id = id.clone();
    // Блокировка держится до insert, чтобы быстрая задача не удалила себя раньше времени.
    let mut guard = map.lock().map_err(|e| e.to_string())?;
    let task = tauri::async_runtime::spawn(async move {
        let last = match run(request, &channel).await {
            Ok(()) => GigaEvent::End,
            Err(message) => GigaEvent::Error { message },
        };
        let _ = channel.send(last);
        if let Ok(mut m) = done_map.lock() {
            m.remove(&done_id);
        }
    });
    guard.insert(id, task);
    Ok(())
}

#[tauri::command]
pub fn gigachat_abort(state: State<'_, GigaRequests>, id: String) {
    if let Ok(mut m) = state.0.lock() {
        if let Some(task) = m.remove(&id) {
            task.abort();
        }
    }
}
