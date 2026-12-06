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
    if s.contains("\\windows\\") || s.ends_with("\\windows") {
        return true;
    }
    if s.contains("\\program files\\") || s.contains("\\program files (x86)\\") {
        return true;
    }
    if s.contains("\\appdata\\") || s.ends_with("\\appdata") {
        return true;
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
            if name.contains('/') || name.contains('\\') || name.contains("..") {
                return Err(format!("недопустимое имя папки: {name}"));
            }
            Ok(home.join(name))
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