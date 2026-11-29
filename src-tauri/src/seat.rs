//! Езда вместе с окном. Пока Орфея сидит на чужом окне, подписываемся на системное событие
//! «окно сдвинулось» (SetWinEventHook только для процесса этого окна) и в тот же миг двигаем окно пета
//! на ту же величину прямо отсюда, без опроса и без круга через JS. В JS уходит событие `seat-moved`
//! с {dx, dy}, чтобы физика знала новое положение. Когда Орфея слезла, поток с подпиской завершается.

use tauri::{AppHandle, Manager};

/// Дескриптор окна пета (0, если окна нет).
pub fn pet_hwnd(app: &AppHandle) -> isize {
    #[cfg(windows)]
    {
        app.get_webview_window("pet")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        0
    }
}

#[cfg(not(windows))]
pub mod imp {
    #[tauri::command]
    pub fn clip_cursor(_rect: Option<[i32; 4]>) {}

    #[tauri::command]
    pub fn seat_watch(_app: tauri::AppHandle, _target: isize) {}
}

#[cfg(windows)]
pub mod imp {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};

    use tauri::{AppHandle, Emitter};
    use windows::Win32::Foundation::{HWND, LPARAM, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetMessageW, GetWindowRect, GetWindowThreadProcessId, IsIconic, PeekMessageW, PostThreadMessageW,
        SetWindowPos, EVENT_OBJECT_LOCATIONCHANGE, MSG, OBJID_WINDOW, PM_NOREMOVE, SWP_NOACTIVATE, SWP_NOSIZE,
        SWP_NOZORDER, WINEVENT_OUTOFCONTEXT, WM_QUIT,
    };

    #[derive(Clone, serde::Serialize)]
    struct SeatMoved {
        /// Новое положение окна пета (физические пиксели).
        x: i32,
        y: i32,
    }

    struct Watch {
        target: isize,
        pet: isize,
        last: RECT,
        thread: u32,
    }

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static WATCH: Mutex<Option<Watch>> = Mutex::new(None);
    /// Номер последней подписки: поток, который опоздал зарегистрироваться, сразу выходит.
    static GEN: AtomicU64 = AtomicU64::new(0);

    /// Больше такого скачка за одно событие не повторяем (окно свернули или увели за экран).
    const MAX_JUMP: i32 = 4000;

    fn bounds(hwnd: HWND) -> Option<RECT> {
        let mut r = RECT::default();
        unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut r as *mut RECT as *mut c_void,
                std::mem::size_of::<RECT>() as u32,
            )
            .ok()?;
        }
        Some(r)
    }

    fn stop() {
        if let Ok(mut g) = WATCH.lock() {
            if let Some(w) = g.take() {
                unsafe {
                    let _ = PostThreadMessageW(w.thread, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
        }
    }

    unsafe extern "system" fn on_event(
        _hook: HWINEVENTHOOK,
        _event: u32,
        hwnd: HWND,
        id_object: i32,
        _child: i32,
        _thread: u32,
        _time: u32,
    ) {
        if id_object != OBJID_WINDOW.0 {
            return; // курсор, каретка и прочие объекты внутри окна
        }
        let (pet, dx, dy) = {
            let Ok(mut g) = WATCH.lock() else { return };
            let Some(w) = g.as_mut() else { return };
            if hwnd.0 as isize != w.target {
                return;
            }
            if unsafe { IsIconic(hwnd) }.as_bool() {
                return; // свернули: пусть JS заметит пропажу окна и уронит Орфею
            }
            let Some(r) = bounds(hwnd) else { return };
            let (dx, dy) = (r.left - w.last.left, r.top - w.last.top);
            if (dx == 0 && dy == 0) || dx.abs() > MAX_JUMP || dy.abs() > MAX_JUMP {
                return;
            }
            w.last = r;
            (w.pet, dx, dy)
        };

        let pet = HWND(pet as *mut c_void);
        let mut pr = RECT::default();
        let (x, y) = unsafe {
            if GetWindowRect(pet, &mut pr).is_err() {
                return;
            }
            let (x, y) = (pr.left + dx, pr.top + dy);
            let _ = SetWindowPos(pet, None, x, y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
            (x, y)
        };
        // В JS шлём не каждое событие (их сотни в секунду, очередь не успевала разбираться и положение
        // в JS отставало от настоящего), а не чаще раза в кадр, и сразу абсолютную позицию: пропущенные
        // события ничего не портят. Последнюю позицию JS всё равно сверит при опросе краёв.
        let now = now_ms();
        if now.saturating_sub(LAST_EMIT.load(Ordering::Relaxed)) < EMIT_EVERY_MS {
            return;
        }
        LAST_EMIT.store(now, Ordering::Relaxed);
        if let Some(app) = APP.get() {
            let _ = app.emit_to("pet", "seat-moved", SeatMoved { x, y });
        }
    }

    static LAST_EMIT: AtomicU64 = AtomicU64::new(0);
    const EMIT_EVERY_MS: u64 = 16;

    fn now_ms() -> u64 {
        static START: OnceLock<std::time::Instant> = OnceLock::new();
        START.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64 + EMIT_EVERY_MS
    }

    /// Начать следить за окном `target` (0 — перестать). Повторный вызов заменяет прежнюю подписку.
    /// Держит курсор в прямоугольнике [left, top, right, bottom] (физ. пиксели); None — отпускает.
    /// Пока Орфею тащат, курсор нельзя увести туда, куда не может уехать она: он остаётся на ладони.
    #[tauri::command]
    pub fn clip_cursor(rect: Option<[i32; 4]>) {
        use windows::Win32::UI::WindowsAndMessaging::ClipCursor;
        unsafe {
            let _ = match rect {
                Some([l, t, r, b]) => {
                    let rc = RECT { left: l, top: t, right: r.max(l + 1), bottom: b.max(t + 1) };
                    ClipCursor(Some(&rc as *const RECT))
                }
                None => ClipCursor(None),
            };
        }
    }

    #[tauri::command]
    pub fn seat_watch(app: AppHandle, target: isize) {
        let _ = APP.set(app.clone());
        let my_gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
        stop();
        if target == 0 {
            return;
        }
        let pet = super::pet_hwnd(&app);
        let hwnd = HWND(target as *mut c_void);
        let Some(last) = bounds(hwnd) else { return };
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32)) };
        if pet == 0 || pid == 0 {
            return;
        }

        std::thread::spawn(move || unsafe {
            // Хук только на процесс этого окна: чужие события до нас даже не доходят.
            let hook = SetWinEventHook(
                EVENT_OBJECT_LOCATIONCHANGE,
                EVENT_OBJECT_LOCATIONCHANGE,
                None,
                Some(on_event),
                pid,
                0,
                WINEVENT_OUTOFCONTEXT,
            );
            if hook.is_invalid() {
                return;
            }
            let mut msg = MSG::default();
            // Создаём очередь сообщений до регистрации, иначе WM_QUIT от stop() некуда положить.
            let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
            {
                let Ok(mut g) = WATCH.lock() else {
                    let _ = UnhookWinEvent(hook);
                    return;
                };
                if GEN.load(Ordering::SeqCst) != my_gen {
                    drop(g);
                    let _ = UnhookWinEvent(hook);
                    return; // пока поток стартовал, Орфея уже слезла или пересела
                }
                *g = Some(Watch { target, pet, last, thread: GetCurrentThreadId() });
            }
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {}
            let _ = UnhookWinEvent(hook);
        });
    }
}
