#[cfg(target_os = "windows")]
use base64::{
    engine::general_purpose::STANDARD,
    Engine as _,
};

use serde::Serialize;

#[cfg(target_os = "windows")]
use windows::{
    Media::Control::{
        GlobalSystemMediaTransportControlsSessionManager as MediaManager,
        GlobalSystemMediaTransportControlsSessionMediaProperties,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
    },
    Storage::Streams::DataReader,
    Win32::{
        Media::Audio::{
            eMultimedia,
            eRender,
            IMMDeviceEnumerator,
            MMDeviceEnumerator,
        },
        System::Com::{
            CoCreateInstance,
            CoInitializeEx,
            CoUninitialize,
            CLSCTX_ALL,
            COINIT_MULTITHREADED,
        },
    },
};

#[cfg(target_os = "windows")]
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;

#[derive(Serialize, Clone)]
pub struct MediaState {
    pub title: String,
    pub artist: String,
    pub source: String,
    pub playing: bool,
    pub position_ms: i64,
    pub duration_ms: i64,
    pub cover_url: Option<String>,
}

// ======================================
// ОБЛОЖКА ТРЕКА
// ======================================

#[cfg(target_os = "windows")]
async fn get_thumbnail_data_url(
    properties: &GlobalSystemMediaTransportControlsSessionMediaProperties,
) -> Option<String> {
    const MAX_IMAGE_SIZE: u64 = 5 * 1024 * 1024;

    let thumbnail = properties.Thumbnail().ok()?;

    let stream = thumbnail
        .OpenReadAsync()
        .ok()?
        .await
        .ok()?;

    let size = stream.Size().ok()?;

    if size == 0 || size > MAX_IMAGE_SIZE || size > u32::MAX as u64 {
        return None;
    }

    let input_stream = stream.GetInputStreamAt(0).ok()?;
    let reader = DataReader::CreateDataReader(&input_stream).ok()?;

    let loaded = reader
        .LoadAsync(size as u32)
        .ok()?
        .await
        .ok()?;

    if loaded == 0 {
        return None;
    }

    let mut bytes = vec![0u8; loaded as usize];

    reader.ReadBytes(&mut bytes).ok()?;

    if bytes.is_empty() {
        return None;
    }

    let mime_type = stream
        .ContentType()
        .ok()
        .map(|value| value.to_string())
        .filter(|value| {
            value.starts_with("image/") && !value.contains(';')
        })
        .unwrap_or_else(|| "image/jpeg".to_string());

    Some(format!(
        "data:{};base64,{}",
        mime_type,
        STANDARD.encode(&bytes)
    ))
}

// ======================================
// ПОЛУЧЕНИЕ СОСТОЯНИЯ МЕДИА
// ======================================

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn get_media_state() -> Result<Option<MediaState>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        tauri::async_runtime::block_on(async {
            let manager = MediaManager::RequestAsync()
                .map_err(|e| e.to_string())?
                .await
                .map_err(|e| e.to_string())?;

            let session = match manager.GetCurrentSession() {
                Ok(session) => session,
                Err(_) => return Ok(None),
            };

            let properties = session
                .TryGetMediaPropertiesAsync()
                .map_err(|e| e.to_string())?
                .await
                .map_err(|e| e.to_string())?;

            let playback = session
                .GetPlaybackInfo()
                .map_err(|e| e.to_string())?;

            let timeline = session
                .GetTimelineProperties()
                .map_err(|e| e.to_string())?;

            let status = playback
                .PlaybackStatus()
                .map_err(|e| e.to_string())?;

            let title = properties
                .Title()
                .map_err(|e| e.to_string())?
                .to_string();

            let artist = properties
                .Artist()
                .map_err(|e| e.to_string())?
                .to_string();

            let source = session
                .SourceAppUserModelId()
                .map_err(|e| e.to_string())?
                .to_string();

            let start_time = timeline
                .StartTime()
                .map_err(|e| e.to_string())?
                .Duration;

            let end_time = timeline
                .EndTime()
                .map_err(|e| e.to_string())?
                .Duration;

            let current_time = timeline
                .Position()
                .map_err(|e| e.to_string())?
                .Duration;

            let position_ms = current_time
                .saturating_sub(start_time)
                .max(0) / 10_000;

            let duration_ms = end_time
                .saturating_sub(start_time)
                .max(0) / 10_000;

            let cover_url = get_thumbnail_data_url(&properties).await;

            Ok(Some(MediaState {
                title,
                artist,
                source,
                playing: status == PlaybackStatus::Playing,
                position_ms,
                duration_ms,
                cover_url,
            }))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ======================================
// УПРАВЛЕНИЕ МЕДИА
// ======================================

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn media_control(action: String) -> Result<bool, String> {
    let manager = MediaManager::RequestAsync()
        .map_err(|e| e.to_string())?
        .await
        .map_err(|e| e.to_string())?;

    let session = manager
        .GetCurrentSession()
        .map_err(|e| e.to_string())?;

    let operation = match action.as_str() {
        "play" => session.TryPlayAsync(),
        "pause" => session.TryPauseAsync(),
        "toggle" => session.TryTogglePlayPauseAsync(),
        "next" => session.TrySkipNextAsync(),
        "previous" => session.TrySkipPreviousAsync(),
        _ => return Err(format!("Unknown media action: {}", action)),
    };

    let result = operation
        .map_err(|e| e.to_string())?
        .await
        .map_err(|e| e.to_string())?;

    Ok(result)
}

// ======================================
// ПЕРЕМЕЩЕНИЕ ПО ТРЕКУ
// ======================================

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn media_seek(position_ms: i64) -> Result<bool, String> {
    if position_ms < 0 {
        return Err("Position cannot be negative".into());
    }

    let position_ticks = position_ms
        .checked_mul(10_000)
        .ok_or_else(|| "Position is too large".to_string())?;

    let manager = MediaManager::RequestAsync()
        .map_err(|e| e.to_string())?
        .await
        .map_err(|e| e.to_string())?;

    let session = manager
        .GetCurrentSession()
        .map_err(|e| e.to_string())?;

    let result = session
        .TryChangePlaybackPositionAsync(position_ticks)
        .map_err(|e| e.to_string())?
        .await
        .map_err(|e| e.to_string())?;

    Ok(result)
}

// ======================================
// СИСТЕМНАЯ ГРОМКОСТЬ WINDOWS
// ======================================

#[cfg(target_os = "windows")]
struct ComGuard;

#[cfg(target_os = "windows")]
impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

#[cfg(target_os = "windows")]
fn with_audio_endpoint<T>(
    callback: impl FnOnce(&IAudioEndpointVolume) -> windows::core::Result<T>,
) -> Result<T, String> {
    unsafe {
        // Инициализируем COM на рабочем потоке.
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);

        if hr.is_err() {
            return Err(format!("CoInitializeEx failed: {hr:?}"));
        }

        // Освобождаем COM при выходе из функции.
        let _com_guard = ComGuard;

        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(
                &MMDeviceEnumerator,
                None,
                CLSCTX_ALL,
            )
            .map_err(|e| e.to_string())?;

        // Получаем основное устройство вывода звука.
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eMultimedia)
            .map_err(|e| e.to_string())?;

        // Получаем интерфейс управления общей громкостью.
        let endpoint: IAudioEndpointVolume = device
            .Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)
            .map_err(|e| e.to_string())?;

        callback(&endpoint).map_err(|e| e.to_string())
    }
}

// Получить системную громкость: 0–100.

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn get_master_volume() -> Result<f32, String> {
    tauri::async_runtime::spawn_blocking(|| {
        with_audio_endpoint(|endpoint| {
            let volume = unsafe {
                endpoint.GetMasterVolumeLevelScalar()?
            };

            Ok(volume * 100.0)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// Установить системную громкость: 0–100.

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn set_master_volume(volume: f32) -> Result<(), String> {
    if !volume.is_finite() || !(0.0..=100.0).contains(&volume) {
        return Err("Громкость должна быть от 0 до 100".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        with_audio_endpoint(|endpoint| {
            unsafe {
                endpoint.SetMasterVolumeLevelScalar(
                    volume / 100.0,
                    std::ptr::null(),
                )?;
            }

            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}