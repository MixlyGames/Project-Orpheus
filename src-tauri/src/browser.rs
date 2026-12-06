//! Мост между приложением и браузером Playwright (sidecar/browser.mjs).
//!
//! Playwright живёт в отдельном процессе Node: Rust его лениво запускает при первом вызове, шлёт строки JSON
//! в stdin и раздаёт ответы из stdout по числовому id. Событие (например, «нужна капча») уходит в окно как
//! Tauri-событие `browser-event`. Когда приложение закрывается, stdin sidecar закрывается сам, и он закрывает браузер.
//!
//! Мост ничего не знает про сайты и модели: это общий канал «метод + параметры», которым пользуются все
//! провайдеры через src/browser/client.ts. Ошибка это короткий код: `no_node`, `no_script`, `sidecar_start`,
//! `sidecar_write`, `sidecar_exit`, `timeout`, а также коды самого sidecar (`captcha_timeout`, `blocked_url` и т.д.).

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

const SCRIPT_REL: &str = "sidecar/browser.mjs";
const DEFAULT_TIMEOUT_MS: u64 = 45_000;
const MAX_TIMEOUT_MS: u64 = 300_000;

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Reply>>>>;

struct Running {
    child: Child,
    stdin: ChildStdin,
}

/// Состояние моста: запущенный sidecar и вызовы, которые ждут ответа.
#[derive(Default)]
pub struct Browser {
    running: Arc<Mutex<Option<Running>>>,
    pending: Pending,
    next_id: AtomicU64,
    /// Выбранный пользователем браузер: None = авто (Edge → Chrome → Chromium).
    channel: Arc<Mutex<Option<String>>>,
}

/// Скрипт sidecar: рядом с ресурсами установленного приложения или в папке проекта (при разработке).
fn find_script(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join(SCRIPT_REL));
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join(SCRIPT_REL));
    candidates.into_iter().find(|p| p.is_file())
}

fn fail_all_pending(pending: &Pending, code: &str) {
    if let Ok(mut map) = pending.lock() {
        for (_, tx) in map.drain() {
            let _ = tx.send(Err(code.to_string()));
        }
    }
}

/// Запускает sidecar, если он ещё не работает.
fn ensure_started(app: &AppHandle, state: &Browser) -> Result<(), String> {
    let mut guard = state.running.lock().map_err(|_| "internal")?;
    if let Some(run) = guard.as_mut() {
        if matches!(run.child.try_wait(), Ok(None)) {
            return Ok(());
        }
        // Процесс умер: вызовы, которые ждали его, больше ничего не получат.
        *guard = None;
        fail_all_pending(&state.pending, "sidecar_exit");
    }

    let script = find_script(app).ok_or("no_script")?;
    let profile = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "internal")?
        .join("browser-profile");

    let channel = state.channel.lock().ok().and_then(|g| g.clone());
    let mut command = Command::new("node");
    command
        .arg(&script)
        .env("ORPHEUS_BROWSER_PROFILE", &profile);
    if let Some(ch) = channel {
        command.env("ORPHEUS_BROWSER_CHANNEL", ch);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: без чёрного окна консоли
    }

    let mut child = command.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "no_node".to_string()
        } else {
            "sidecar_start".to_string()
        }
    })?;
    let pid = child.id();
    let stdin = child.stdin.take().ok_or("sidecar_start")?;
    let stdout = child.stdout.take().ok_or("sidecar_start")?;
    let stderr = child.stderr.take().ok_or("sidecar_start")?;

    // Журнал sidecar попадает в консоль приложения (виден при `tauri dev`).
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            eprintln!("{line}");
        }
    });

    let pending = Arc::clone(&state.pending);
    let running = Arc::clone(&state.running);
    let handle = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                let reply: Reply = if msg.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    Err(msg
                        .pointer("/error/code")
                        .and_then(Value::as_str)
                        .unwrap_or("internal")
                        .to_string())
                };
                let tx = pending.lock().ok().and_then(|mut map| map.remove(&id));
                if let Some(tx) = tx {
                    let _ = tx.send(reply);
                }
            } else if msg.get("event").is_some() {
                let _ = handle.emit("browser-event", msg);
            }
        }
        // stdout закрылся: процесс завершился. Сбрасываем состояние, но только если оно всё ещё про этот процесс.
        if let Ok(mut guard) = running.lock() {
            if guard.as_ref().is_some_and(|r| r.child.id() == pid) {
                *guard = None;
                fail_all_pending(&pending, "sidecar_exit");
            }
        }
    });

    *guard = Some(Running { child, stdin });
    Ok(())
}

/// Общий вызов браузера: `method` и `params` как в sidecar/browser.mjs.
/// Ответ это JSON результата. Таймаут по умолчанию 45 с, максимум 300 с (для случая, когда нужно решить капчу).
#[tauri::command]
pub async fn browser_call(
    app: AppHandle,
    state: State<'_, Browser>,
    method: String,
    params: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    ensure_started(&app, &state)?;

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = mpsc::channel::<Reply>();
    state.pending.lock().map_err(|_| "internal")?.insert(id, tx);

    let line = json!({ "id": id, "method": method, "params": params.unwrap_or(Value::Null) }).to_string();
    let written = {
        let mut guard = state.running.lock().map_err(|_| "internal")?;
        match guard.as_mut() {
            Some(run) => writeln!(run.stdin, "{line}").and_then(|_| run.stdin.flush()).is_ok(),
            None => false,
        }
    };
    if !written {
        if let Ok(mut map) = state.pending.lock() {
            map.remove(&id);
        }
        return Err("sidecar_write".into());
    }

    let wait = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(1_000, MAX_TIMEOUT_MS));
    let outcome = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(wait))
        .await
        .map_err(|_| "internal".to_string())?;

    match outcome {
        Ok(reply) => reply,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            if let Ok(mut map) = state.pending.lock() {
                map.remove(&id);
            }
            Err("timeout".into())
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("sidecar_exit".into()),
    }
}

/// Останавливает sidecar: он закроет браузер и завершится сам. Следующий вызов запустит его заново.
#[tauri::command]
pub fn browser_stop(state: State<'_, Browser>) -> Result<(), String> {
    if let Ok(mut guard) = state.running.lock() {
        if let Some(run) = guard.take() {
            drop(run.stdin); // конец потока ввода = просьба завершиться
        }
    }
    fail_all_pending(&state.pending, "sidecar_exit");
    Ok(())
}

/// Запоминает выбранный браузер и перезапускает sidecar, чтобы следующий вызов стартовал с ним.
/// `channel`: "msedge" | "chrome" | "chromium" | null (авто).
#[tauri::command]
pub fn browser_set_channel(state: State<'_, Browser>, channel: Option<String>) -> Result<(), String> {
    {
        let mut guard = state.channel.lock().map_err(|_| "internal")?;
        *guard = channel;
    }
    // Перезапуск: закрываем текущий sidecar, следующий вызов поднимет новый с новым env.
    if let Ok(mut guard) = state.running.lock() {
        if let Some(run) = guard.take() {
            drop(run.stdin);
        }
    }
    fail_all_pending(&state.pending, "sidecar_exit");
    Ok(())
}