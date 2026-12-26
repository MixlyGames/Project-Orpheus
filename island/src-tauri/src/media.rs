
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
};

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
            value.starts_with("image/")
                && !value.contains(';')
        })
        .unwrap_or_else(|| "image/jpeg".to_string());

    Some(format!(
        "data:{};base64,{}",
        mime_type,
        STANDARD.encode(&bytes)
    ))
}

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
