use std::path::{Component, Path, PathBuf};
use std::process::Command;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

const MAX_CONTENT_BYTES: usize = 256 * 1024;
const MAX_READ_BYTES: usize = 256 * 1024;
const MAX_OUTPUT_CHARS: usize = 12_000;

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
        std::fs::create_dir_all(d)
            .map_err(|e| format!("Не удалось создать папку {}: {e}", d.display()))?;
    }

    Ok(out)
}

fn read_home(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let home = app.path().home_dir()
        .map_err(|e| format!("Не удалось определить профиль пользователя: {e}"))?;

    if !home.is_dir() {
        return Err("Папка профиля пользователя не найдена".into());
    }

    Ok(home)
}

fn is_forbidden(full: &Path) -> bool {
    let s = full.to_string_lossy().to_lowercase();

    let forbidden = [
        "\\windows",
        "\\program files",
        "\\program files (x86)",
        "\\programdata",
        "\\$recycle.bin",
        "\\system volume information",
        "\\boot",
        "\\recovery",
        "\\perflogs",
        "\\appdata",
    ];

    if forbidden.iter().any(|f| s.contains(f)) {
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

fn safe_relative(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();

    if trimmed.is_empty() {
        return Err("Путь пустой".into());
    }

    let p = Path::new(trimmed);

    if p.is_absolute() {
        return Err("Абсолютные пути запрещены".into());
    }

    let mut out = PathBuf::new();

    for comp in p.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => return Err("Путь содержит запрещённый компонент".into()),
        }
    }

    if out.as_os_str().is_empty() {
        return Err("Путь пустой".into());
    }

    Ok(out)
}

fn pick_write_root(roots: &[PathBuf], root: Option<&str>) -> Result<PathBuf, String> {
    match root {
        None | Some("") => roots.first().cloned()
            .ok_or_else(|| "Нет доступных папок для записи".into()),

        Some(name) => roots.iter()
            .find(|r| {
                r.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.eq_ignore_ascii_case(name))
                    .unwrap_or(false)
            })
            .cloned()
            .ok_or_else(|| format!("Неизвестная папка: {name}")),
    }
}

fn pick_read_root(home: &Path, root: Option<&str>) -> Result<PathBuf, String> {
    match root {
        None | Some("") => Ok(home.to_path_buf()),
        Some(name) => Ok(home.join(safe_relative(name)?)),
    }
}

fn canonical_inside(path: &Path, base: &Path) -> Result<PathBuf, String> {
    let canonical_base = std::fs::canonicalize(base)
        .map_err(|e| format!("Не удалось проверить базовую папку: {e}"))?;

    let canonical_path = std::fs::canonicalize(path)
        .map_err(|e| format!("Путь не найден: {e}"))?;

    if !canonical_path.starts_with(&canonical_base) {
        return Err("Путь выходит за пределы разрешённой папки".into());
    }

    if is_forbidden(&canonical_path) {
        return Err("Доступ к этой папке запрещён".into());
    }

    Ok(canonical_path)
}

#[tauri::command]
pub async fn create_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    root: Option<String>,
) -> Result<String, String> {
    if content.len() > MAX_CONTENT_BYTES {
        return Err("Содержимое файла превышает лимит 256 КБ".into());
    }

    let rel = safe_relative(&path)?;
    let roots = write_roots(&app)?;
    let base = pick_write_root(&roots, root.as_deref())?;
    let full = base.join(rel);

    if is_forbidden(&full) {
        return Err("Запись в эту папку запрещена".into());
    }

    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Не удалось создать папку: {e}"))?;

        let canonical_parent = std::fs::canonicalize(parent)
            .map_err(|e| format!("Не удалось проверить папку: {e}"))?;
        let canonical_base = std::fs::canonicalize(&base)
            .map_err(|e| format!("Не удалось проверить корень: {e}"))?;

        if !canonical_parent.starts_with(&canonical_base)
            || is_forbidden(&canonical_parent)
        {
            return Err("Запись за пределами разрешённой папки запрещена".into());
        }
    }

    use std::io::Write;

    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&full)
        .map_err(|e| format!("Не удалось создать файл: {e}"))?;

    file.write_all(content.as_bytes())
        .map_err(|e| format!("Не удалось записать файл: {e}"))?;

    Ok(format!("Файл создан: {}", full.display()))
}

#[tauri::command]
pub async fn read_file(
    app: tauri::AppHandle,
    path: String,
    root: Option<String>,
) -> Result<String, String> {
    let rel = safe_relative(&path)?;
    let home = read_home(&app)?;
    let base = pick_read_root(&home, root.as_deref())?;
    let full = canonical_inside(&base.join(rel), &base)?;

    if !full.is_file() {
        return Err("Указанный путь не является файлом".into());
    }

    let meta = std::fs::metadata(&full)
        .map_err(|e| format!("Не удалось получить размер файла: {e}"))?;

    if meta.len() > MAX_READ_BYTES as u64 {
        return Err("Файл слишком большой для чтения (лимит 256 КБ)".into());
    }

    let bytes = std::fs::read(&full)
        .map_err(|e| format!("Не удалось прочитать файл: {e}"))?;

    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Err("Бинарные файлы читать нельзя".into());
    }

    String::from_utf8(bytes)
        .map_err(|_| "Файл не является корректным UTF-8".into())
}

#[derive(serde::Serialize)]
pub struct FileEntry {
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
}

#[tauri::command]
pub async fn list_files(
    app: tauri::AppHandle,
    root: Option<String>,
) -> Result<Vec<FileEntry>, String> {
    let home = read_home(&app)?;
    let base = pick_read_root(&home, root.as_deref())?;
    let base = canonical_inside(&base, &home)?;

    if !base.is_dir() {
        return Err("Указанный путь не является папкой".into());
    }

    let mut out = Vec::new();

    for entry in std::fs::read_dir(&base)
        .map_err(|e| format!("Не удалось прочитать папку: {e}"))?
        .flatten()
    {
        let path = entry.path();

        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };

        if name.starts_with('.') {
            continue;
        }

        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };

        if metadata.file_type().is_symlink() {
            continue;
        }

        let is_dir = metadata.is_dir();
        out.push(FileEntry {
            name,
            size: if is_dir { 0 } else { metadata.len() },
            is_dir,
        });
    }

    out.sort_by(|a, b| {
        b.is_dir.cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(out)
}

fn run_fixed_program(program: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new(program)
        .args(args)
        .output()
        .map_err(|e| format!("Не удалось выполнить системный запрос: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);

    let mut result = if stdout.trim().is_empty() {
        stderr.to_string()
    } else {
        stdout.to_string()
    };

    result.truncate(MAX_OUTPUT_CHARS);

    if !output.status.success() && result.trim().is_empty() {
        return Err("Системный запрос завершился с ошибкой".into());
    }

    Ok(result)
}

fn resolve_app(executable: &str) -> Result<PathBuf, String> {
    let input = PathBuf::from(executable);

    if input.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Путь к приложению содержит запрещённый компонент".into());
    }

    let mut candidates = Vec::new();

    if input.is_absolute() {
        candidates.push(input);
    } else {
        let system_root = std::env::var_os("WINDIR")
            .map(PathBuf::from)
            .ok_or("Не удалось определить папку Windows")?;

        candidates.push(system_root.join("System32").join(executable));

        if Path::new(executable).extension().is_none() {
            candidates.push(
                system_root.join("System32").join(format!("{executable}.exe"))
            );
        }

        for variable in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Some(value) = std::env::var_os(variable) {
                let root = PathBuf::from(value);

                if variable == "LOCALAPPDATA" {
                    candidates.push(root.join("Programs").join(executable));
                } else {
                    candidates.push(root.join(executable));
                }

                if Path::new(executable).extension().is_none() {
                    candidates.push(root.join(format!("{executable}.exe")));
                }
            }
        }
    }

    let mut allowed_roots = Vec::new();

    for variable in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "WINDIR"] {
        if let Some(value) = std::env::var_os(variable) {
            let root = PathBuf::from(value);

            if variable == "LOCALAPPDATA" {
                allowed_roots.push(root.join("Programs"));
            } else if variable == "WINDIR" {
                allowed_roots.push(root.join("System32"));
            } else {
                allowed_roots.push(root);
            }
        }
    }

    for candidate in candidates {
        let full = match std::fs::canonicalize(&candidate) {
            Ok(p) => p,
            Err(_) => continue,
        };

        if !full.is_file()
            || full.extension().and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("exe")) != Some(true)
        {
            continue;
        }

        let allowed = allowed_roots.iter().any(|root| {
            std::fs::canonicalize(root)
                .map(|r| full.starts_with(r))
                .unwrap_or(false)
        });

        if allowed {
            return Ok(full);
        }
    }

    Err("Приложение не найдено в разрешённых папках установки".into())
}

fn open_with_explorer(path: &Path) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(path)
        .spawn()
        .map_err(|e| format!("Не удалось открыть Проводник: {e}"))?;

    Ok(())
}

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
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, path, root, app_name, arguments_json, target, process);
        return Err("Орфей поддерживает управление компьютером только в Windows".into());
    }

    #[cfg(target_os = "windows")]
    {
        match operation.as_str() {
            "launch_app" => {
                let name = app_name.as_deref()
                    .ok_or("Не указано имя приложения")?;

                let full = resolve_app(name)?;

                let args: Vec<String> = match arguments_json {
                    Some(json) => serde_json::from_str(&json)
                        .map_err(|_| "Аргументы должны быть JSON-массивом строк")?,
                    None => Vec::new(),
                };

                if args.len() > 16
                    || args.iter().any(|a| a.len() > 1024 || a.contains('\0'))
                {
                    return Err("Недопустимые аргументы запуска".into());
                }

                let child = Command::new(&full)
                    .args(&args)
                    .spawn()
                    .map_err(|e| format!("Не удалось запустить приложение: {e}"))?;

                Ok(format!("Запущено: {} (PID {})", full.display(), child.id()))
            }

            "open_url" => {
                let url = app_name.as_deref()
                    .ok_or("Не указан адрес сайта")?
                    .trim();

                let lower = url.to_ascii_lowercase();

                if !(lower.starts_with("https://") || lower.starts_with("http://"))
                    || url.len() > 2048
                    || url.chars().any(|c| c.is_control() || c.is_whitespace())
                {
                    return Err("Разрешены только корректные HTTP и HTTPS ссылки".into());
                }

                app.opener()
                    .open_url(url, None::<&str>)
                    .map_err(|e| format!("Не удалось открыть ссылку: {e}"))?;

                Ok(format!("Открыта ссылка: {url}"))
            }

            "open_file" | "open_folder" => {
                let relative = safe_relative(
                    path.as_deref().ok_or("Не указан путь")?
                )?;

                let home = read_home(&app)?;
                let base = pick_read_root(&home, root.as_deref())?;
                let full = canonical_inside(&base.join(relative), &base)?;

                if operation == "open_file" && !full.is_file() {
                    return Err("Это не файл".into());
                }

                if operation == "open_folder" && !full.is_dir() {
                    return Err("Это не папка".into());
                }

                open_with_explorer(&full)?;

                Ok(format!("Открыто: {}", full.display()))
            }

            "get_system_info" => {
                let os = std::env::consts::OS;
                let arch = std::env::consts::ARCH;
                let computer = std::env::var("COMPUTERNAME")
                    .unwrap_or_else(|_| "неизвестно".into());
                let user = std::env::var("USERNAME")
                    .unwrap_or_else(|_| "неизвестно".into());

                let details = run_fixed_program(
                    "systeminfo.exe",
                    &["/FO", "LIST"]
                ).unwrap_or_else(|e| e);

                Ok(format!(
                    "Операционная система: {os}\nАрхитектура: {arch}\nКомпьютер: {computer}\nПользователь: {user}\n\nСведения Windows:\n{details}"
                ))
            }

            "get_cpu_usage" => {
                run_fixed_program(
                    "typeperf.exe",
                    &[r"\Processor(_Total)\% Processor Time", "-sc", "1"]
                )
            }

            "get_memory_info" => {
                run_fixed_program(
                    "systeminfo.exe",
                    &["/FO", "LIST"]
                ).map(|output| {
                    output.lines()
                        .filter(|line| {
                            let l = line.to_lowercase();
                            l.contains("physical memory")
                                || l.contains("виртуальной")
                                || l.contains("физической памяти")
                                || l.contains("virtual memory")
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            }

            "get_disk_info" => {
                run_fixed_program(
                    "wmic.exe",
                    &["logicaldisk", "get", "Caption,FreeSpace,Size,FileSystem"]
                )
            }

            "get_network_info" => {
                run_fixed_program("ipconfig.exe", &["/all"])
            }

            "list_processes" => {
                run_fixed_program("tasklist.exe", &["/FO", "CSV", "/NH"])
            }

            "move_file" | "copy_file" => {
                let from_rel = safe_relative(
                    path.as_deref().ok_or("Не указан исходный путь")?
                )?;

                let to_rel = safe_relative(
                    target.as_deref().ok_or("Не указан целевой путь")?
                )?;

                let home = read_home(&app)?;
                let base = pick_read_root(&home, root.as_deref())?;
                let from = canonical_inside(&base.join(from_rel), &base)?;
                let to = base.join(to_rel);

                if from.is_dir() {
                    return Err("Перемещение и копирование папок через этот инструмент отключено".into());
                }

                if let Some(parent) = to.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("Не удалось создать папку назначения: {e}"))?;

                    let canonical_parent = std::fs::canonicalize(parent)
                        .map_err(|e| format!("Не удалось проверить папку назначения: {e}"))?;
                    let canonical_base = std::fs::canonicalize(&base)
                        .map_err(|e| format!("Не удалось проверить корневую папку: {e}"))?;

                    if !canonical_parent.starts_with(&canonical_base)
                        || is_forbidden(&canonical_parent)
                    {
                        return Err("Папка назначения запрещена".into());
                    }
                }

                if to.exists() {
                    return Err("Файл назначения уже существует. Перезапись запрещена".into());
                }

                if operation == "copy_file" {
                    std::fs::copy(&from, &to)
                        .map_err(|e| format!("Не удалось скопировать файл: {e}"))?;
                    Ok(format!("Файл скопирован: {}", to.display()))
                } else {
                    std::fs::rename(&from, &to)
                        .map_err(|e| format!("Не удалось переместить файл: {e}"))?;
                    Ok(format!("Файл перемещён: {}", to.display()))
                }
            }

            "delete_file" | "run_file" | "run_shell" | "kill_process" => {
                Err(format!(
                    "Операция «{operation}» отключена в целях безопасности"
                ))
            }

            _ => Err(format!("Неизвестная операция: {operation}")),
        }
    }
}