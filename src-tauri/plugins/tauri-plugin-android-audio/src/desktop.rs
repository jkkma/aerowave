//! Desktop command responses for Android-only features.

use crate::models::{
    AlarmIdPayload, AlarmLogExport, AlarmSettingsPayload, AlarmState, ArtworkPayload, FolderInfo,
    FolderPathPayload, MetadataEnabledPayload, PlayPayload, PlaybackState, RandomTrackPayload,
    SaveBackupFilePayload, SetPlayerFullscreenPayload, SkipAlarmPayload, SleepTimerPayload,
    SleepTimerSnapshot, SyncAlarmsPayload, TestAlarmPayload, TrackPick, VolumePayload,
};

#[tauri::command]
pub(super) fn play(_payload: PlayPayload) -> Result<PlaybackState, String> {
    Err("Android background audio is only available on Android".into())
}

#[tauri::command]
pub(super) fn pause() -> PlaybackState {
    PlaybackState::default()
}

#[tauri::command]
pub(super) fn resume() -> Result<PlaybackState, String> {
    Err("Android background audio is only available on Android".into())
}

#[tauri::command]
pub(super) fn stop() -> PlaybackState {
    PlaybackState::default()
}

#[tauri::command]
pub(super) fn get_state() -> PlaybackState {
    PlaybackState::default()
}

#[tauri::command]
pub(super) fn set_volume(_payload: VolumePayload) -> PlaybackState {
    PlaybackState::default()
}

#[tauri::command]
pub(super) fn set_player_fullscreen(_payload: SetPlayerFullscreenPayload) -> Result<(), String> {
    Err("Android player fullscreen is only available on Android".into())
}

#[tauri::command]
pub(super) fn update_artwork(_payload: ArtworkPayload) -> PlaybackState {
    PlaybackState::default()
}

#[tauri::command]
pub(super) fn set_metadata_enabled(_payload: MetadataEnabledPayload) -> PlaybackState {
    PlaybackState::default()
}

#[tauri::command]
pub(super) fn set_sleep_timer(_payload: SleepTimerPayload) -> Result<SleepTimerSnapshot, String> {
    Err("Android background audio is only available on Android".into())
}

#[tauri::command]
pub(super) fn cancel_sleep_timer() -> SleepTimerSnapshot {
    SleepTimerSnapshot::default()
}

#[tauri::command]
pub(super) fn get_sleep_timer() -> SleepTimerSnapshot {
    SleepTimerSnapshot::default()
}

#[tauri::command]
pub(super) fn sync_alarms(_payload: SyncAlarmsPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn get_alarm_state() -> AlarmState {
    AlarmState::default()
}

#[tauri::command]
pub(super) fn restore_alarms(_payload: SyncAlarmsPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn skip_alarm(_payload: SkipAlarmPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn snooze_alarm(_payload: AlarmIdPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn dismiss_alarm(_payload: AlarmIdPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn test_alarm(_payload: TestAlarmPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn open_alarm_settings(_payload: AlarmSettingsPayload) -> Result<AlarmState, String> {
    Err("Android alarms are only available on Android".into())
}

#[tauri::command]
pub(super) fn export_alarm_logs() -> Result<Option<AlarmLogExport>, String> {
    Err("Android alarm logs are only available on Android".into())
}

#[tauri::command]
pub(super) fn pick_folder() -> Result<Option<FolderInfo>, String> {
    Err("Android folders are only available on Android".into())
}

#[tauri::command]
pub(super) fn folder_info(_payload: FolderPathPayload) -> Result<FolderInfo, String> {
    Err("Android folders are only available on Android".into())
}

#[tauri::command]
pub(super) fn random_track(_payload: RandomTrackPayload) -> Result<TrackPick, String> {
    Err("Android folders are only available on Android".into())
}

#[tauri::command]
pub(super) fn read_backup_file() -> Result<Option<String>, String> {
    Err("Android documents are only available on Android".into())
}

#[tauri::command]
pub(super) fn save_backup_file(_payload: SaveBackupFilePayload) -> Result<Option<String>, String> {
    Err("Android documents are only available on Android".into())
}
