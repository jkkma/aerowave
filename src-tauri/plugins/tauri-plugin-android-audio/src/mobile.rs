use tauri::{
    ipc::{CommandArg, CommandItem, InvokeError},
    plugin::{PluginApi, PluginHandle},
    Runtime, State,
};

use crate::models::{
    AlarmIdPayload, AlarmLogExport, AlarmSettingsPayload, AlarmState, ArtworkPayload, FolderInfo,
    FolderPathPayload, MetadataEnabledPayload, PlayPayload, PlaybackState, RandomTrackPayload,
    SaveBackupFilePayload, SetPlayerFullscreenPayload, SkipAlarmPayload, SleepTimerPayload,
    SleepTimerSnapshot, StreamTitlePayload, SyncAlarmsPayload, TestAlarmPayload, TrackPick,
    VolumePayload,
};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeAlarmSync {
    alarms_json: Option<String>,
    expected_revision: Option<u64>,
    stations_json: String,
    backup_folder: Option<String>,
    backup_restore: bool,
    raw_recovery_name: Option<String>,
}

impl TryFrom<SyncAlarmsPayload> for NativeAlarmSync {
    type Error = String;

    fn try_from(payload: SyncAlarmsPayload) -> Result<Self, Self::Error> {
        Ok(Self {
            expected_revision: payload.expected_revision,
            alarms_json: payload
                .alarms
                .map(|v| serde_json::to_string(&v))
                .transpose()
                .map_err(|e| e.to_string())?,
            stations_json: serde_json::to_string(&payload.stations).map_err(|e| e.to_string())?,
            backup_folder: payload.backup_folder,
            backup_restore: false,
            raw_recovery_name: None,
        })
    }
}

#[derive(serde::Deserialize)]
struct BackupAlarmRestore {
    rejected: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeTestAlarm {
    alarm_json: String,
}

const PLUGIN_IDENTIFIER: &str = "com.aerowave.audio";

pub struct AndroidAudio<R: Runtime>(PluginHandle<R>);

pub(super) fn init<R: Runtime>(api: PluginApi<R, ()>) -> Result<AndroidAudio<R>, String> {
    api.register_android_plugin(PLUGIN_IDENTIFIER, "AndroidAudioPlugin")
        .map(AndroidAudio)
        .map_err(|error| error.to_string())
}

impl<'de, R: Runtime> CommandArg<'de, R> for &'de AndroidAudio<R> {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        State::<AndroidAudio<R>>::from_command(command).map(|state| state.inner())
    }
}

impl<R: Runtime> AndroidAudio<R> {
    pub fn set_player_fullscreen(&self, payload: SetPlayerFullscreenPayload) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("setPlayerFullscreen", payload)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn update_stream_title(&self, payload: StreamTitlePayload) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("updateStreamTitle", payload)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn get_sleep_timer(&self) -> Result<SleepTimerSnapshot, String> {
        self.0
            .run_mobile_plugin("getSleepTimer", ())
            .map_err(|error| error.to_string())
    }

    pub fn restore_alarms(&self, payload: SyncAlarmsPayload) -> Result<AlarmState, String> {
        let native = NativeAlarmSync::try_from(payload)?;
        self.0
            .run_mobile_plugin("restoreAlarms", native)
            .map_err(|e| e.to_string())
    }

    pub fn restore_backup_alarms(
        &self,
        payload: SyncAlarmsPayload,
        recovery_name: Option<&str>,
    ) -> Result<Option<String>, String> {
        let mut payload = NativeAlarmSync::try_from(payload)?;
        payload.backup_restore = true;
        payload.raw_recovery_name = recovery_name.map(str::to_owned);
        self.0
            .run_mobile_plugin::<BackupAlarmRestore>("restoreAlarms", payload)
            .map(|result| result.rejected)
            .map_err(|e| e.to_string())
    }

    pub fn get_alarm_state(&self) -> Result<AlarmState, String> {
        self.0
            .run_mobile_plugin("getAlarmState", ())
            .map_err(|e| e.to_string())
    }

    pub async fn read_backup_file(&self) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin_async("readBackupFile", ())
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn save_backup_file(
        &self,
        payload: SaveBackupFilePayload,
    ) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin_async("saveBackupFile", payload)
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn save_recovery_file(&self, name: &str) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin_async("saveRecoveryFile", serde_json::json!({ "name": name }))
            .await
            .map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub(super) fn play<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: PlayPayload,
) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("play", payload)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn pause<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("pause", ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn resume<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("resume", ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn stop<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("stop", ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn get_state<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("getState", ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn set_volume<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: VolumePayload,
) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("setVolume", payload)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn set_player_fullscreen<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SetPlayerFullscreenPayload,
) -> Result<(), String> {
    audio.set_player_fullscreen(payload)
}

#[tauri::command]
pub(super) fn update_artwork<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: ArtworkPayload,
) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("updateArtwork", payload)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn set_metadata_enabled<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: MetadataEnabledPayload,
) -> Result<PlaybackState, String> {
    audio
        .0
        .run_mobile_plugin("setMetadataEnabled", payload)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn set_sleep_timer<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SleepTimerPayload,
) -> Result<SleepTimerSnapshot, String> {
    audio
        .0
        .run_mobile_plugin("setSleepTimer", payload)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn cancel_sleep_timer<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<SleepTimerSnapshot, String> {
    audio
        .0
        .run_mobile_plugin("cancelSleepTimer", ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub(super) fn get_sleep_timer<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<SleepTimerSnapshot, String> {
    audio.get_sleep_timer()
}

#[tauri::command]
pub(super) fn sync_alarms<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SyncAlarmsPayload,
) -> Result<AlarmState, String> {
    let native = NativeAlarmSync::try_from(payload)?;
    audio
        .0
        .run_mobile_plugin("syncAlarms", native)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn get_alarm_state<R: Runtime>(audio: &AndroidAudio<R>) -> Result<AlarmState, String> {
    audio.get_alarm_state()
}

#[tauri::command]
pub(super) fn restore_alarms<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SyncAlarmsPayload,
) -> Result<AlarmState, String> {
    audio.restore_alarms(payload)
}

#[tauri::command]
pub(super) fn skip_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SkipAlarmPayload,
) -> Result<AlarmState, String> {
    audio
        .0
        .run_mobile_plugin("skipAlarm", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn snooze_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: AlarmIdPayload,
) -> Result<AlarmState, String> {
    audio
        .0
        .run_mobile_plugin("snoozeAlarm", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn dismiss_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: AlarmIdPayload,
) -> Result<AlarmState, String> {
    audio
        .0
        .run_mobile_plugin("dismissAlarm", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn test_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: TestAlarmPayload,
) -> Result<AlarmState, String> {
    let native = NativeTestAlarm {
        alarm_json: serde_json::to_string(&payload.alarm).map_err(|e| e.to_string())?,
    };
    audio
        .0
        .run_mobile_plugin("testAlarm", native)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn open_alarm_settings<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: AlarmSettingsPayload,
) -> Result<AlarmState, String> {
    audio
        .0
        .run_mobile_plugin("openAlarmSettings", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn export_alarm_logs<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<Option<AlarmLogExport>, String> {
    audio
        .0
        .run_mobile_plugin("exportAlarmLogs", ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn pick_folder<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<Option<FolderInfo>, String> {
    audio
        .0
        .run_mobile_plugin("pickFolder", ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn folder_info<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: FolderPathPayload,
) -> Result<FolderInfo, String> {
    audio
        .0
        .run_mobile_plugin("folderInfo", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) fn random_track<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: RandomTrackPayload,
) -> Result<TrackPick, String> {
    audio
        .0
        .run_mobile_plugin("randomTrack", payload)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(super) async fn read_backup_file<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<Option<String>, String> {
    audio.read_backup_file().await
}

#[tauri::command]
pub(super) async fn save_backup_file<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SaveBackupFilePayload,
) -> Result<Option<String>, String> {
    audio.save_backup_file(payload).await
}
