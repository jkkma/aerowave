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
    pub fn play(&self, payload: PlayPayload) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("play", payload)
            .map_err(|error| error.to_string())
    }

    pub fn pause(&self) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("pause", ())
            .map_err(|error| error.to_string())
    }

    pub fn resume(&self) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("resume", ())
            .map_err(|error| error.to_string())
    }

    pub fn stop(&self) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("stop", ())
            .map_err(|error| error.to_string())
    }

    pub fn get_state(&self) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("getState", ())
            .map_err(|error| error.to_string())
    }

    pub fn set_volume(&self, payload: VolumePayload) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("setVolume", payload)
            .map_err(|error| error.to_string())
    }

    pub fn set_player_fullscreen(&self, payload: SetPlayerFullscreenPayload) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("setPlayerFullscreen", payload)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn update_artwork(&self, payload: ArtworkPayload) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("updateArtwork", payload)
            .map_err(|error| error.to_string())
    }

    pub fn set_metadata_enabled(
        &self,
        payload: MetadataEnabledPayload,
    ) -> Result<PlaybackState, String> {
        self.0
            .run_mobile_plugin("setMetadataEnabled", payload)
            .map_err(|error| error.to_string())
    }

    pub fn update_stream_title(&self, payload: StreamTitlePayload) -> Result<(), String> {
        self.0
            .run_mobile_plugin::<serde_json::Value>("updateStreamTitle", payload)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn set_sleep_timer(
        &self,
        payload: SleepTimerPayload,
    ) -> Result<SleepTimerSnapshot, String> {
        self.0
            .run_mobile_plugin("setSleepTimer", payload)
            .map_err(|error| error.to_string())
    }

    pub fn cancel_sleep_timer(&self) -> Result<SleepTimerSnapshot, String> {
        self.0
            .run_mobile_plugin("cancelSleepTimer", ())
            .map_err(|error| error.to_string())
    }

    pub fn get_sleep_timer(&self) -> Result<SleepTimerSnapshot, String> {
        self.0
            .run_mobile_plugin("getSleepTimer", ())
            .map_err(|error| error.to_string())
    }

    pub fn sync_alarms(&self, payload: SyncAlarmsPayload) -> Result<AlarmState, String> {
        let native = NativeAlarmSync::try_from(payload)?;
        self.0
            .run_mobile_plugin("syncAlarms", native)
            .map_err(|e| e.to_string())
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

    pub fn skip_alarm(&self, payload: SkipAlarmPayload) -> Result<AlarmState, String> {
        self.0
            .run_mobile_plugin("skipAlarm", payload)
            .map_err(|e| e.to_string())
    }

    pub fn snooze_alarm(&self, payload: AlarmIdPayload) -> Result<AlarmState, String> {
        self.0
            .run_mobile_plugin("snoozeAlarm", payload)
            .map_err(|e| e.to_string())
    }

    pub fn dismiss_alarm(&self, payload: AlarmIdPayload) -> Result<AlarmState, String> {
        self.0
            .run_mobile_plugin("dismissAlarm", payload)
            .map_err(|e| e.to_string())
    }

    pub fn test_alarm(&self, payload: TestAlarmPayload) -> Result<AlarmState, String> {
        let native = NativeTestAlarm {
            alarm_json: serde_json::to_string(&payload.alarm).map_err(|e| e.to_string())?,
        };
        self.0
            .run_mobile_plugin("testAlarm", native)
            .map_err(|e| e.to_string())
    }

    pub fn open_alarm_settings(&self, payload: AlarmSettingsPayload) -> Result<AlarmState, String> {
        self.0
            .run_mobile_plugin("openAlarmSettings", payload)
            .map_err(|e| e.to_string())
    }

    pub fn pick_folder(&self) -> Result<Option<FolderInfo>, String> {
        self.0
            .run_mobile_plugin("pickFolder", ())
            .map_err(|e| e.to_string())
    }

    pub fn export_alarm_logs(&self) -> Result<Option<AlarmLogExport>, String> {
        self.0
            .run_mobile_plugin("exportAlarmLogs", ())
            .map_err(|e| e.to_string())
    }

    pub fn folder_info(&self, payload: FolderPathPayload) -> Result<FolderInfo, String> {
        self.0
            .run_mobile_plugin("folderInfo", payload)
            .map_err(|e| e.to_string())
    }

    pub fn random_track(&self, payload: RandomTrackPayload) -> Result<TrackPick, String> {
        self.0
            .run_mobile_plugin("randomTrack", payload)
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
    audio.play(payload)
}

#[tauri::command]
pub(super) fn pause<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio.pause()
}

#[tauri::command]
pub(super) fn resume<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio.resume()
}

#[tauri::command]
pub(super) fn stop<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio.stop()
}

#[tauri::command]
pub(super) fn get_state<R: Runtime>(audio: &AndroidAudio<R>) -> Result<PlaybackState, String> {
    audio.get_state()
}

#[tauri::command]
pub(super) fn set_volume<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: VolumePayload,
) -> Result<PlaybackState, String> {
    audio.set_volume(payload)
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
    audio.update_artwork(payload)
}

#[tauri::command]
pub(super) fn set_metadata_enabled<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: MetadataEnabledPayload,
) -> Result<PlaybackState, String> {
    audio.set_metadata_enabled(payload)
}

#[tauri::command]
pub(super) fn set_sleep_timer<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: SleepTimerPayload,
) -> Result<SleepTimerSnapshot, String> {
    audio.set_sleep_timer(payload)
}

#[tauri::command]
pub(super) fn cancel_sleep_timer<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<SleepTimerSnapshot, String> {
    audio.cancel_sleep_timer()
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
    audio.sync_alarms(payload)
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
    audio.skip_alarm(payload)
}

#[tauri::command]
pub(super) fn snooze_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: AlarmIdPayload,
) -> Result<AlarmState, String> {
    audio.snooze_alarm(payload)
}

#[tauri::command]
pub(super) fn dismiss_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: AlarmIdPayload,
) -> Result<AlarmState, String> {
    audio.dismiss_alarm(payload)
}

#[tauri::command]
pub(super) fn test_alarm<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: TestAlarmPayload,
) -> Result<AlarmState, String> {
    audio.test_alarm(payload)
}

#[tauri::command]
pub(super) fn open_alarm_settings<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: AlarmSettingsPayload,
) -> Result<AlarmState, String> {
    audio.open_alarm_settings(payload)
}

#[tauri::command]
pub(super) fn export_alarm_logs<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<Option<AlarmLogExport>, String> {
    audio.export_alarm_logs()
}

#[tauri::command]
pub(super) fn pick_folder<R: Runtime>(
    audio: &AndroidAudio<R>,
) -> Result<Option<FolderInfo>, String> {
    audio.pick_folder()
}

#[tauri::command]
pub(super) fn folder_info<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: FolderPathPayload,
) -> Result<FolderInfo, String> {
    audio.folder_info(payload)
}

#[tauri::command]
pub(super) fn random_track<R: Runtime>(
    audio: &AndroidAudio<R>,
    payload: RandomTrackPayload,
) -> Result<TrackPick, String> {
    audio.random_track(payload)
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
