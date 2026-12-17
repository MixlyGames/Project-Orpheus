//! Файловые инструменты для облачных провайдеров: create_file, read_file, list_files.
//!
//! Чтение и просмотр — весь профиль пользователя (C:\Users\<user>), кроме AppData и скрытых.
//! Запись — только в «рабочие» папки: Рабочий стол, Документы\Orpheus, Загрузки.
//! Системные папки (Windows, Program Files, AppData) и скрытые (.ssh, .git и т.п.) запрещены.
//! Абсолютные пути и «..» отбиваются. Перезаписи нет: если файл уже есть — ошибка.

use std::path::{Component, Path, PathBuf};
use tauri::Manager;

const MAX_CONTENT_BYTES: usize = 256 * 1024;
const MAX_READ_BYTES: usize = 256 * 1024;

/// Корни для записи: только рабочие папки, чтобы модель не сыпала файлы по всему профилю.
fn write_roots(app: &tauri::AppHandle) -> Result<Vec<PathBuf>, String> {
    let p = app.path();
    let mut out = Vec::new();
    if let Ok(d) = p.desktop_dir() {
        out.push(d);
    }
    if let Ok(d) = p.document_dir() {
        out.push(d.join("Orpheus"));
    }
    if let Ok(d) = p.download_dir() {
        out.push(d);
    }
    for d in &out {
        std::fs::create_dir_all(d).map_err(|e| format!("не создать папку {}: {e}", d.display()))?;
    }
    Ok(out)
}

/// Корень для чтения и просмотра: профиль пользователя. AppData и скрытые отбивает is_forbidden.
fn read_home(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let home = app.path().home_dir().map_err(|e| format!("нет домашней папки: {e}"))?;
    if !home.is_dir() {
        return Err(format!("профиль не найден: {}", home.display()));
    }
    Ok(home)
}

/// Системные и скрытые папки: сюда нельзя, даже если они вдруг попали в корни.
fn is_forbidden(full: &Path) -> bool {
    let s = full.to_string_lossy().to_lowercase();
    let forbidden = [
        "\\windows\\", "\\windows",
        "\\program files\\", "\\program files (x86)\\",
        "\\programdata\\", "\\programdata",
        "\\$recycle.bin\\", "\\$recycle.bin",
        "\\system volume information\\", "\\system volume information",
        "\\boot\\", "\\boot",
        "\\recovery\\", "\\recovery",
        "\\perflogs\\", "\\perflogs",
        "\\appdata\\", "\\appdata",
    ];
    for f in forbidden {
        if s.contains(f) || s.ends_with(f.trim_end_matches('\\')) {
            return true;
        }
    }
    for comp in full.components() {
        if let Component::Normal(seg) = comp {
            if let Some(name) = seg.to_str() {
                if name.starts_with('.') && name.len() > 1 {
                    return true;
                }
            }
        }
    }
    false
}

/// Проверяет относительный путь: только обычные компоненты, никаких `..`/корней.
fn safe_relative(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("пустой путь".into());
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        return Err("абсолютный путь запрещён".into());
    }
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return Err("путь с «..» или корнем запрещён".into()),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("пустой путь".into());
    }
    Ok(out)
}

/// Для записи: выбирает корень по имени (Desktop / Orpheus / Downloads). Без имени — первый доступный.
fn pick_write_root(roots: &[PathBuf], root: Option<&str>) -> Result<PathBuf, String> {
    match root {
        None | Some("") => Ok(roots[0].clone()),
        Some(name) => roots
            .iter()
            .find(|r| {
                r.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.eq_ignore_ascii_case(name))
                    .unwrap_or(false)
            })
            .cloned()
            .ok_or_else(|| format!("неизвестная папка: {name}")),
    }
}

/// Для чтения: `root` — подпапка внутри профиля (Desktop, Documents, Downloads…), без слэшей и «..».
fn pick_read_root(home: &Path, root: Option<&str>) -> Result<PathBuf, String> {
    match root {
        None | Some("") => Ok(home.to_path_buf()),
        Some(name) => {
            let rel = safe_relative(name)?;
            Ok(home.join(rel))
        }
    }
}

/// Создаёт новый файл в одной из разрешённых папок. Возвращает полный путь.
#[tauri::command]
pub async fn create_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    root: Option<String>,
) -> Result<String, String> {
    if content.len() > MAX_CONTENT_BYTES {
        return Err(format!(
            "слишком большой файл: {} байт (предел {})",
            content.len(),
            MAX_CONTENT_BYTES
        ));
    }

    let rel = safe_relative(&path)?;
    let roots = write_roots(&app)?;
    if roots.is_empty() {
        return Err("нет доступных папок для записи".into());
    }

    let base = pick_write_root(&roots, root.as_deref())?;
    let full = base.join(&rel);
    if is_forbidden(&full) {
        return Err("эта папка запрещена".into());
    }
    if full.exists() {
        return Err(format!("файл уже существует: {}", full.display()));
    }
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("не создать папку: {e}"))?;
    }

    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&full)
        .map_err(|e| format!("не создать файл: {e}"))?;
    f.write_all(content.as_bytes())
        .map_err(|e| format!("не записать файл: {e}"))?;

    Ok(full.to_string_lossy().into_owned())
}

/// Читает текстовый файл из профиля пользователя. Возвращает содержимое.
#[tauri::command]
pub async fn read_file(
    app: tauri::AppHandle,
    path: String,
    root: Option<String>,
) -> Result<String, String> {
    let rel = safe_relative(&path)?;
    let home = read_home(&app)?;
    let base = pick_read_root(&home, root.as_deref())?;
    let full = base.join(&rel);
    if is_forbidden(&full) {
        return Err("эта папка запрещена".into());
    }
    if !full.exists() {
        return Err(format!("файл не найден: {}", full.display()));
    }
    if !full.is_file() {
        return Err("это не файл".into());
    }

    let meta = std::fs::metadata(&full).map_err(|e| format!("не прочитать размер: {e}"))?;
    if meta.len() > MAX_READ_BYTES as u64 {
        return Err(format!(
            "файл слишком большой: {} байт (предел {})",
            meta.len(),
            MAX_READ_BYTES
        ));
    }

    let bytes = std::fs::read(&full).map_err(|e| format!("не прочитать файл: {e}"))?;
    // Бинарник: в первых 8 КБ есть NUL-байт.
    let probe = &bytes[..bytes.len().min(8192)];
    if probe.contains(&0u8) {
        return Err("это бинарный файл, читать нельзя".into());
    }

    String::from_utf8(bytes).map_err(|_| "файл не в UTF-8".to_string())
}

/// Элемент списка файлов: имя, размер в байтах (0 для папок), признак папки.
#[derive(serde::Serialize)]
pub struct FileEntry {
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
}

/// Показывает содержимое папки в профиле. Без рекурсии, только верхний уровень.
#[tauri::command]
pub async fn list_files(
    app: tauri::AppHandle,
    root: Option<String>,
) -> Result<Vec<FileEntry>, String> {
    let home = read_home(&app)?;
    let base = pick_read_root(&home, root.as_deref())?;
    if is_forbidden(&base) {
        return Err("эта папка запрещена".into());
    }
    if !base.is_dir() {
        return Err("это не папка".into());
    }

    let mut out = Vec::new();
    let entries = std::fs::read_dir(&base).map_err(|e| format!("не прочитать папку: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        // Скрытые файлы (начинаются с точки) не показываем.
        if name.starts_with('.') {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        let size = if is_dir { 0 } else { meta.len() };
        out.push(FileEntry { name, size, is_dir });
    }

    // Сначала папки, потом файлы; внутри — по имени.
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}
/// Универсальная команда: запуск приложений, shell, файловые операции, процессы.
/// Все опасные операции (shell, удаление) проходят через подтверждение на стороне TS.
#[tauri::command]
pub async fn execute_command(
    app: tauri::AppHandle,
    operation: String,
    path: Option<String>,
    root: Option<String>,
    app_name: Option<String>,
    arguments_json: Option<String>,
    target: Option<String>,
    process: Option<String>,
) -> Result<String, String> {
    use std::process::Command;

    match operation.as_str() {
        // ==================== ЗАПУСК ПРИЛОЖЕНИЙ ====================
        "launch_app" => {
            let executable = app_name
                .as_deref()
                .ok_or("Не указано имя приложения")?;

            let name = std::path::Path::new(executable)
                .file_name()
                .and_then(|v| v.to_str())
                .ok_or("Некорректное имя приложения")?
                .to_ascii_lowercase();

            let blocked = [
                "cmd.exe", "powershell.exe", "pwsh.exe", "wscript.exe",
                "cscript.exe", "mshta.exe", "rundll32.exe", "regsvr32.exe",
                "python.exe", "pythonw.exe", "node.exe", "bash.exe",
                "sh.exe", "curl.exe", "certutil.exe",
            ];
            if blocked.contains(&name.as_str()) {
                return Err("Эта оболочка или интерпретатор не разрешены. Используй run_shell.".into());
            }

            #[cfg(target_os = "windows")]
            {
                use std::path::PathBuf;
                let input = PathBuf::from(executable);
                let mut candidates = Vec::new();

                if input.is_absolute() {
                    candidates.push(input);
                } else {
                    let path_var = std::env::var_os("PATH").unwrap_or_default();
                    for dir in std::env::split_paths(&path_var) {
                        candidates.push(dir.join(executable));
                        if std::path::Path::new(executable).extension().is_none() {
                            candidates.push(dir.join(format!("{executable}.exe")));
                        }
                    }
                }

                let mut resolved: Option<PathBuf> = None;
                for candidate in candidates {
                    if let Ok(p) = std::fs::canonicalize(&candidate) {
                        if p.is_file()
                            && p.extension().and_then(|v| v.to_str())
                                .map(|v| v.eq_ignore_ascii_case("exe")) == Some(true)
                        {
                            resolved = Some(p);
                            break;
                        }
                    }
                }
                let full = resolved.ok_or("Приложение не найдено. Укажи полный путь к EXE.")?;

                let mut allowed_roots: Vec<PathBuf> = Vec::new();
                if let Some(v) = std::env::var_os("ProgramFiles") {
                    allowed_roots.push(PathBuf::from(v));
                }
                if let Some(v) = std::env::var_os("ProgramFiles(x86)") {
                    allowed_roots.push(PathBuf::from(v));
                }
                if let Some(v) = std::env::var_os("LOCALAPPDATA") {
                let p = PathBuf::from(v);
                allowed_roots.push(p.join("Programs"));
                allowed_roots.push(p.join("Microsoft").join("WindowsApps"));
                }
                if let Some(v) = std::env::var_os("WINDIR") {
                    allowed_roots.push(PathBuf::from(v).join("System32"));
                }

                let mut inside = false;
                for root in allowed_roots {
                    if let Ok(root) = std::fs::canonicalize(root) {
                        if full.starts_with(&root) {
                            inside = true;
                            break;
                        }
                    }
                }
                if !inside {
                    return Err("Запуск разрешён только из стандартных папок установки".into());
                }

                let args: Vec<String> = match arguments_json {
                    Some(json) => serde_json::from_str(&json)
                        .map_err(|_| "Аргументы должны быть JSON-массивом строк")?,
                    None => Vec::new(),
                };
                if args.len() > 32 || args.iter().any(|a| a.len() > 2048 || a.contains('\0')) {
                    return Err("Слишком много аргументов или недопустимый аргумент".into());
                }

                let child = Command::new(&full)
                    .args(&args)
                    .spawn()
                    .map_err(|e| format!("Не удалось запустить: {e}"))?;
                return Ok(format!("Запущено: {} (PID {})", full.display(), child.id()));
            }

            #[cfg(not(target_os = "windows"))]
            {
                return Err("Запуск приложений только для Windows".into());
            }
        }

        // ==================== SHELL (cmd / powershell) ====================
        "run_shell" => {
            let cmd = app_name
                .as_deref()
                .ok_or("Не указана команда для shell")?;

            if cmd.len() > 4096 || cmd.contains('\0') {
                return Err("Команда слишком длинная или содержит недопустимые символы".into());
            }

            #[cfg(target_os = "windows")]
            {
                let shell = if cmd.trim_start().to_lowercase().starts_with("powershell") {
                    "powershell.exe"
                } else {
                    "cmd.exe"
                };
                let args = if shell == "powershell.exe" {
                    vec!["-NoProfile".to_string(), "-Command".to_string(), cmd.to_string()]
                } else {
                    vec!["/C".to_string(), cmd.to_string()]
                };

                let output = Command::new(shell)
                    .args(&args)
                    .output()
                    .map_err(|e| format!("Не удалось выполнить команду: {e}"))?;

                let stdout = String::from_utf8_lossy(&output.stdout);
                let stderr = String::from_utf8_lossy(&output.stderr);
                let code = output.status.code().unwrap_or(-1);

                return Ok(format!(
                    "exit code: {}\n--- stdout ---\n{}\n--- stderr ---\n{}",
                    code,
                    stdout.chars().take(8000).collect::<String>(),
                    stderr.chars().take(4000).collect::<String>()
                ));
            }

            #[cfg(not(target_os = "windows"))]
            {
                return Err("run_shell только для Windows".into());
            }
        }

        // ==================== ОТКРЫТЬ ФАЙЛ ====================
        "open_file" | "run_file" => {
            let relative = safe_relative(
                path.as_deref().ok_or("Не указан путь к файлу")?
            )?;

            let home = read_home(&app)?;
            let base = pick_read_root(&home, root.as_deref())?;
            let full = base.join(relative);
            if is_forbidden(&full) {
                return Err("Доступ к этой папке запрещён".into());
            }

            let full = std::fs::canonicalize(&full)
                .map_err(|e| format!("Файл не найден: {e}"))?;

            if !full.is_file() {
                return Err("Указанный путь не является файлом".into());
            }

            let canonical_base = std::fs::canonicalize(&base)
                .map_err(|e| format!("Не удалось проверить папку: {e}"))?;
            if !full.starts_with(&canonical_base) {
                return Err("Путь выходит за пределы разрешённой папки".into());
            }

            if operation == "run_file" {
                if full.extension().and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("exe")) != Some(true)
                {
                    return Err("Разрешён запуск только .exe".into());
                }
                #[cfg(target_os = "windows")]
                {
                    Command::new(&full).spawn()
                        .map_err(|e| format!("Не удалось запустить EXE: {e}"))?;
                    return Ok(format!("Программа запущена: {}", full.display()));
                }
                #[cfg(not(target_os = "windows"))]
                {
                    return Err("run_file только для Windows".into());
                }
            }

            #[cfg(target_os = "windows")]
            {
                Command::new("explorer.exe").arg(&full).spawn()
                    .map_err(|e| format!("Не удалось открыть: {e}"))?;
                return Ok(format!("Файл открыт: {}", full.display()));
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err("open_file только для Windows".into());
            }
        }

        // ==================== УДАЛИТЬ ФАЙЛ ====================
        "delete_file" => {
            let relative = safe_relative(
                path.as_deref().ok_or("Не указан путь к файлу")?
            )?;
            let home = read_home(&app)?;
            let base = pick_read_root(&home, root.as_deref())?;
            let full = base.join(relative);
            if is_forbidden(&full) {
                return Err("Доступ к этой папке запрещён".into());
            }

            let full = std::fs::canonicalize(&full)
                .map_err(|e| format!("Файл не найден: {e}"))?;

            let canonical_base = std::fs::canonicalize(&base)
                .map_err(|e| format!("Не удалось проверить папку: {e}"))?;
            if !full.starts_with(&canonical_base) {
                return Err("Путь выходит за пределы разрешённой папки".into());
            }

            if full.is_dir() {
                std::fs::remove_dir_all(&full)
                    .map_err(|e| format!("Не удалось удалить папку: {e}"))?;
                return Ok(format!("Папка удалена: {}", full.display()));
            } else {
                std::fs::remove_file(&full)
                    .map_err(|e| format!("Не удалось удалить файл: {e}"))?;
                return Ok(format!("Файл удалён: {}", full.display()));
            }
        }

        // ==================== ПЕРЕМЕСТИТЬ / ПЕРЕИМЕНОВАТЬ ====================
        "move_file" => {
            let from_rel = safe_relative(
                path.as_deref().ok_or("Не указан исходный путь")?
            )?;
            let to_rel = safe_relative(
                target.as_deref().ok_or("Не указан целевой путь")?
            )?;
            let home = read_home(&app)?;
            let base = pick_read_root(&home, root.as_deref())?;
            let from = base.join(from_rel);
            let to = base.join(to_rel);
            if is_forbidden(&from) || is_forbidden(&to) {
                return Err("Доступ к этой папке запрещён".into());
            }

            let from = std::fs::canonicalize(&from)
                .map_err(|e| format!("Исходный файл не найден: {e}"))?;
            let canonical_base = std::fs::canonicalize(&base)
                .map_err(|e| format!("Не удалось проверить папку: {e}"))?;
            if !from.starts_with(&canonical_base) {
                return Err("Исходный путь выходит за пределы разрешённой папки".into());
            }
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Не создать папку: {e}"))?;
            }
            std::fs::rename(&from, &to)
                .map_err(|e| format!("Не удалось переместить: {e}"))?;
            return Ok(format!("Перемещено: {} -> {}", from.display(), to.display()));
        }

        // ==================== СКОПИРОВАТЬ ====================
        "copy_file" => {
            let from_rel = safe_relative(
                path.as_deref().ok_or("Не указан исходный путь")?
            )?;
            let to_rel = safe_relative(
                target.as_deref().ok_or("Не указан целевой путь")?
            )?;
            let home = read_home(&app)?;
            let base = pick_read_root(&home, root.as_deref())?;
            let from = base.join(from_rel);
            let to = base.join(to_rel);
            if is_forbidden(&from) || is_forbidden(&to) {
                return Err("Доступ к этой папке запрещён".into());
            }

            let from = std::fs::canonicalize(&from)
                .map_err(|e| format!("Исходный файл не найден: {e}"))?;
            let canonical_base = std::fs::canonicalize(&base)
                .map_err(|e| format!("Не удалось проверить папку: {e}"))?;
            if !from.starts_with(&canonical_base) {
                return Err("Исходный путь выходит за пределы разрешённой папки".into());
            }
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Не создать папку: {e}"))?;
            }
            std::fs::copy(&from, &to)
                .map_err(|e| format!("Не удалось скопировать: {e}"))?;
            return Ok(format!("Скопировано: {} -> {}", from.display(), to.display()));
        }

        // ==================== СПИСОК ПРОЦЕССОВ ====================
        "list_processes" => {
            #[cfg(target_os = "windows")]
            {
                let output = Command::new("tasklist")
                    .args(["/FO", "CSV", "/NH"])
                    .output()
                    .map_err(|e| format!("Не удалось получить список процессов: {e}"))?;
                let text = String::from_utf8_lossy(&output.stdout);
                return Ok(text.chars().take(16000).collect::<String>());
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err("list_processes только для Windows".into());
            }
        }

        // ==================== УБИТЬ ПРОЦЕСС ====================
        "kill_process" => {
            let proc = process
                .as_deref()
                .or(app_name.as_deref())
                .ok_or("Не указан процесс (PID или имя)")?;

            #[cfg(target_os = "windows")]
            {
                let output = Command::new("taskkill")
                    .args(["/F", "/PID", proc])
                    .output()
                    .or_else(|_| {
                        Command::new("taskkill")
                            .args(["/F", "/IM", proc])
                            .output()
                    })
                    .map_err(|e| format!("Не удалось убить процесс: {e}"))?;
                let text = String::from_utf8_lossy(&output.stdout);
                let err = String::from_utf8_lossy(&output.stderr);
                return Ok(format!("{}\n{}", text, err));
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err("kill_process только для Windows".into());
            }
        }

        _ => Err(format!("Неизвестная операция: {operation}")),
    }
}