mod models;

#[cfg(not(target_os = "android"))]
mod desktop;
#[cfg(target_os = "android")]
mod mobile;

#[cfg(not(target_os = "android"))]
use desktop as commands;
#[cfg(target_os = "android")]
use mobile as commands;
#[cfg(target_os = "android")]
use mobile::AndroidAudio;

pub use models::{
    AlarmDefinition, AlarmIdPayload, AlarmLogExport, AlarmSettingsPayload, AlarmSource, AlarmState,
    AlarmStation, ArtworkPayload, FolderInfo, FolderPathPayload, MetadataEnabledPayload,
    PlayPayload, PlaybackState, RandomTrackPayload, SaveBackupFilePayload,
    SetPlayerFullscreenPayload, SkipAlarmPayload, SleepTimer, SleepTimerPayload,
    SleepTimerSnapshot, SyncAlarmsPayload, TestAlarmPayload, TrackPick, VolumePayload,
};

use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime,
};

#[cfg(target_os = "android")]
use tauri::Manager;

/// Publishes relay metadata directly to Android's media session. The relay can
/// keep calling this when the `WebView` is suspended because JNI work is moved
/// off its streaming task and stale source URLs are rejected on the native side.
pub fn update_stream_title<R: Runtime>(app: &AppHandle<R>, source_url: String, title: String) {
    #[cfg(target_os = "android")]
    {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = app
                .state::<AndroidAudio<R>>()
                .update_stream_title(models::StreamTitlePayload { source_url, title })
            {
                eprintln!("Android stream-title update failed: {error}");
            }
        });
    }
    #[cfg(not(target_os = "android"))]
    let _ = (app, source_url, title);
}

/// Read the current native alarm snapshot.
///
/// # Errors
///
/// Returns an error when the Android bridge rejects the request or cannot
/// decode the native response.
pub fn android_alarm_state<R: Runtime>(app: &AppHandle<R>) -> Result<AlarmState, String> {
    #[cfg(target_os = "android")]
    {
        app.state::<AndroidAudio<R>>().get_alarm_state()
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(desktop::get_alarm_state())
    }
}

/// Restore alarms through the native Android scheduler.
///
/// # Errors
///
/// Returns an error when the payload cannot be encoded, the restore is
/// rejected, or the caller is on another platform.
pub fn restore_android_alarms<R: Runtime>(
    app: &AppHandle<R>,
    payload: SyncAlarmsPayload,
) -> Result<AlarmState, String> {
    #[cfg(target_os = "android")]
    {
        app.state::<AndroidAudio<R>>().restore_alarms(payload)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        desktop::restore_alarms(payload)
    }
}

/// Restore a confirmed setup. The generated recovery name authorizes saving an
/// unreadable preference before replacement, inside the native writer lock.
///
/// # Errors
///
/// Returns an error if the native commit outcome cannot be confirmed. A
/// definite refusal before any native mutation returns its reason in `Ok`.
#[cfg(target_os = "android")]
pub fn restore_android_backup_alarms<R: Runtime>(
    app: &AppHandle<R>,
    payload: SyncAlarmsPayload,
    recovery_name: Option<&str>,
) -> Result<Option<String>, String> {
    app.state::<AndroidAudio<R>>()
        .restore_backup_alarms(payload, recovery_name)
}

/// Open a backup using Android's document picker.
///
/// # Errors
///
/// Returns an error if the picker or read fails.
#[cfg(target_os = "android")]
pub async fn read_android_backup_file<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Option<String>, String> {
    app.state::<AndroidAudio<R>>().read_backup_file().await
}

/// Report that Android's document picker is unavailable on this platform.
#[cfg(not(target_os = "android"))]
pub fn read_android_backup_file<R: Runtime>(
    _app: &AppHandle<R>,
) -> impl std::future::Future<Output = Result<Option<String>, String>> {
    std::future::ready(desktop::read_backup_file())
}

/// Save a backup using Android's document picker.
///
/// # Errors
///
/// Returns an error if the picker or write fails.
#[cfg(target_os = "android")]
pub async fn save_android_backup_file<R: Runtime>(
    app: &AppHandle<R>,
    payload: SaveBackupFilePayload,
) -> Result<Option<String>, String> {
    app.state::<AndroidAudio<R>>()
        .save_backup_file(payload)
        .await
}

/// Copy a private recovery file using Android's document picker. The caller
/// selects a generated recovery filename from the app's own config directory.
///
/// # Errors
///
/// Returns an error if the recovery name is invalid or the picker or copy fails.
#[cfg(target_os = "android")]
pub async fn save_android_recovery_file<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
) -> Result<Option<String>, String> {
    app.state::<AndroidAudio<R>>()
        .save_recovery_file(name)
        .await
}

/// Report that Android's document picker is unavailable on this platform.
#[cfg(not(target_os = "android"))]
pub fn save_android_backup_file<R: Runtime>(
    _app: &AppHandle<R>,
    payload: SaveBackupFilePayload,
) -> impl std::future::Future<Output = Result<Option<String>, String>> {
    std::future::ready(desktop::save_backup_file(payload))
}

/// Register the audio bridge commands available on this platform.
#[must_use]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("android-audio").invoke_handler(tauri::generate_handler![
        commands::play,
        commands::pause,
        commands::resume,
        commands::stop,
        commands::get_state,
        commands::set_volume,
        commands::set_player_fullscreen,
        commands::update_artwork,
        commands::set_metadata_enabled,
        commands::set_sleep_timer,
        commands::cancel_sleep_timer,
        commands::get_sleep_timer,
        commands::sync_alarms,
        commands::get_alarm_state,
        commands::restore_alarms,
        commands::skip_alarm,
        commands::snooze_alarm,
        commands::dismiss_alarm,
        commands::test_alarm,
        commands::open_alarm_settings,
        commands::export_alarm_logs,
        commands::pick_folder,
        commands::folder_info,
        commands::random_track,
        commands::read_backup_file,
        commands::save_backup_file,
    ]);
    #[cfg(target_os = "android")]
    let builder = builder.setup(|app, api| {
        let audio = mobile::init(api).map_err(std::io::Error::other)?;
        app.manage(audio);
        Ok(())
    });
    builder.build()
}
