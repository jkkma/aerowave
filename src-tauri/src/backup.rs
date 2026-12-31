//! User-visible backup I/O and the guarded restore boundary.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
#[cfg(desktop)]
use tauri::Manager;
use tauri::{AppHandle, Emitter};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;

use crate::store::{Alarm, AppData, RestoreCallbackError, Store};
use crate::{scheduler, AppState, CommandApp};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPreview {
    data: AppData,
    station_count: usize,
    alarm_count: usize,
    enabled_alarm_count: usize,
    has_folder_paths: bool,
    warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRestoreResult {
    #[serde(flatten)]
    data: AppData,
    #[serde(skip_serializing_if = "Option::is_none")]
    raw_recovery_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unreadable_native_recovery: Option<bool>,
}

fn parsed(content: &str) -> Result<(AppData, Vec<String>), String> {
    let (value, warnings) = aerowave_core::backup::inspect(content)?;
    let data: AppData =
        serde_json::from_value(value).map_err(|e| format!("Backup data is invalid: {e}"))?;
    Ok((data, warnings))
}

fn encode(data: &AppData) -> Result<String, String> {
    let value = serde_json::to_value(data).map_err(|e| e.to_string())?;
    aerowave_core::backup::encode(&value)
}

#[tauri::command]
#[cfg(desktop)]
pub fn create_backup(state: &AppState, alarms: Option<Vec<Alarm>>) -> Result<String, String> {
    let mut data = state.store.snapshot();
    if let Some(alarms) = alarms {
        data.alarms = alarms;
    }
    encode(&data)
}

#[cfg(mobile)]
#[tauri::command]
pub fn create_backup(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    alarms: Option<Vec<Alarm>>,
) -> Result<String, String> {
    let mut data = state.store.snapshot();
    let native = tauri_plugin_android_audio::android_alarm_state(app)?;
    if native.saved_alarms_unreadable() {
        return Err(native
            .error
            .unwrap_or_else(|| "Saved Android alarms could not be read".into()));
    }
    if let Some(alarms) = alarms {
        data.alarms = alarms;
    } else {
        data.alarms = native
            .alarms
            .iter()
            .map(android_backup_alarm)
            .collect::<Result<Vec<_>, _>>()?;
    }
    encode(&data)
}

#[cfg(mobile)]
fn android_backup_alarm(
    native: &tauri_plugin_android_audio::AlarmDefinition,
) -> Result<Alarm, String> {
    let mut alarm: Alarm = serde_json::to_value(native)
        .and_then(serde_json::from_value)
        .map_err(|e| e.to_string())?;
    alarm.volume = aerowave_core::backup::android_backup_volume(alarm.volume)
        .ok_or("Saved Android alarm volume is invalid")?;
    Ok(alarm)
}

#[tauri::command]
pub fn inspect_backup(content: &str) -> Result<BackupPreview, String> {
    let (data, mut warnings) = parsed(content)?;
    let has_folder_paths = data
        .settings
        .backup_folder
        .as_deref()
        .is_some_and(|s| !s.is_empty())
        || data
            .settings
            .shuffle_folder
            .as_deref()
            .is_some_and(|s| !s.is_empty())
        || data.alarms.iter().any(
            |a| matches!(&a.source, crate::store::AlarmSource::Folder { path } if !path.is_empty()),
        )
        || data.settings.alarm_defaults.as_ref().is_some_and(
            |a| matches!(&a.source, crate::store::AlarmSource::Folder { path } if !path.is_empty()),
        );
    if has_folder_paths {
        warnings.push("Music folder paths may need to be selected again on this device.".into());
    }
    Ok(BackupPreview {
        station_count: data.stations.len(),
        alarm_count: data.alarms.len(),
        enabled_alarm_count: data.alarms.iter().filter(|a| a.enabled).count(),
        has_folder_paths,
        warnings,
        data,
    })
}

#[tauri::command]
pub async fn read_backup_file(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(mobile)]
    return tauri_plugin_android_audio::read_android_backup_file(&app).await;
    #[cfg(desktop)]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut dialog = app.dialog().file().add_filter("Aerowave backup", &["json"]);
        if let Some(window) = app.get_webview_window("main") {
            dialog = dialog.set_parent(&window);
        }
        dialog.pick_file(move |path| {
            let _ = tx.send(path);
        });
        let Some(chosen) = rx
            .await
            .map_err(|_| "Backup picker closed unexpectedly".to_string())?
        else {
            return Ok(None);
        };
        let path = chosen
            .into_path()
            .map_err(|e| format!("Could not read the chosen path: {e}"))?;
        tauri::async_runtime::spawn_blocking(move || read_backup_content(&path).map(Some))
            .await
            .map_err(|e| format!("Backup reader stopped unexpectedly: {e}"))?
    }
}

/// Read the last recorded copy made by Restore. Older versions had no pointer,
/// so retain a filename scan for those and for an unusable pointer.
#[tauri::command]
pub async fn read_recovery_backup(
    app: AppHandle,
    state: &AppState,
) -> Result<Option<RecoveryBackup>, String> {
    #[cfg(desktop)]
    let _ = app;
    let dir = state
        .store
        .path()
        .parent()
        .ok_or_else(|| "Could not locate the settings directory".to_string())?
        .to_path_buf();
    let recovery = tauri::async_runtime::spawn_blocking(move || find_recovery_backup(&dir))
        .await
        .map_err(|e| format!("Recovery reader stopped unexpectedly: {e}"))??;
    match recovery {
        None => Ok(None),
        Some(RecoveryFile::Backup(content)) => Ok(Some(RecoveryBackup::Backup(content))),
        #[cfg(desktop)]
        Some(RecoveryFile::Raw(path)) => Err(format!(
            "The previous setup could not be exported as a backup. The original settings were kept at {}.",
            path.display()
        )),
        #[cfg(mobile)]
        Some(RecoveryFile::Raw(path)) => {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("Recovery backup name is invalid")?;
            let includes_unreadable_alarms = fs::symlink_metadata(path.with_extension("json.android-alarms-original"))
                .is_ok_and(|meta| meta.file_type().is_file());
            let raw_recovery_saved =
                tauri_plugin_android_audio::save_android_recovery_file(&app, name).await?;
            Ok(Some(RecoveryBackup::RawCopy { raw_recovery_saved, includes_unreadable_alarms }))
        }
    }
}

#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum RecoveryBackup {
    Backup(String),
    #[cfg(mobile)]
    RawCopy {
        raw_recovery_saved: Option<String>,
        includes_unreadable_alarms: bool,
    },
}

enum RecoveryFile {
    Backup(String),
    Raw(PathBuf),
}

fn find_recovery_backup(dir: &Path) -> Result<Option<RecoveryFile>, String> {
    if let Some(content) =
        Store::latest_recovery_path(dir).and_then(|path| read_valid_recovery(&path))
    {
        return Ok(Some(content));
    }
    let mut copies = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| format!("Could not list recovery backups: {e}"))? {
        let entry = entry.map_err(|e| format!("Could not list recovery backups: {e}"))?;
        // Reject links, including a link that happens to carry our file name.
        if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some((stamp, number)) = aerowave_core::backup::recovery_name(name)
            .or_else(|| aerowave_core::backup::raw_recovery_name(name))
        else {
            continue;
        };
        copies.push((stamp.to_string(), number, entry.path()));
    }
    copies.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, path) in copies {
        if let Some(content) = read_valid_recovery(&path) {
            return Ok(Some(content));
        }
    }
    Ok(None)
}

fn read_valid_recovery(path: &Path) -> Option<RecoveryFile> {
    if !fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file()) {
        return None;
    }
    if path
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(aerowave_core::backup::raw_recovery_name)
        .is_some()
    {
        return Some(RecoveryFile::Raw(path.to_path_buf()));
    }
    read_backup_content(path)
        .ok()
        .filter(|content| parsed(content).is_ok())
        .map(RecoveryFile::Backup)
}

fn read_backup_content(path: &Path) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|e| format!("Could not open backup: {e}"))?;
    let mut bytes = Vec::new();
    file.take((aerowave_core::backup::MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read backup: {e}"))?;
    if bytes.len() > aerowave_core::backup::MAX_BYTES {
        return Err("Backup exceeds the 2 MiB limit".into());
    }
    String::from_utf8(bytes).map_err(|_| "Backup must be UTF-8 JSON".into())
}

#[tauri::command]
pub async fn save_backup_file(app: AppHandle, content: String) -> Result<Option<String>, String> {
    parsed(&content)?;
    #[cfg(mobile)]
    return tauri_plugin_android_audio::save_android_backup_file(
        &app,
        tauri_plugin_android_audio::SaveBackupFilePayload { content },
    )
    .await;
    #[cfg(desktop)]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut dialog = app
            .dialog()
            .file()
            .add_filter("Aerowave backup", &["json"])
            .set_file_name("aerowave-backup.json");
        if let Some(window) = app.get_webview_window("main") {
            dialog = dialog.set_parent(&window);
        }
        dialog.save_file(move |path| {
            let _ = tx.send(path);
        });
        let Some(chosen) = rx
            .await
            .map_err(|_| "Backup picker closed unexpectedly".to_string())?
        else {
            return Ok(None);
        };
        let path = chosen
            .into_path()
            .map_err(|e| format!("Could not use the chosen path: {e}"))?;
        tauri::async_runtime::spawn_blocking(move || {
            write_backup_content(&path, &content)?;
            Ok(Some(path.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|e| format!("Backup writer stopped unexpectedly: {e}"))?
    }
}

#[cfg(desktop)]
fn write_backup_content(path: &Path, content: &str) -> Result<(), String> {
    aerowave_core::backup::write_new_backup(path, content.as_bytes()).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("Could not create backup (choose a new file name): {e}")
        } else {
            format!("Could not finish backup: {e}")
        }
    })
}

#[tauri::command]
pub fn restore_backup(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    content: &str,
) -> Result<BackupRestoreResult, String> {
    let value = aerowave_core::backup::prepare_restore(content)?;
    let imported: AppData =
        serde_json::from_value(value).map_err(|e| format!("Backup data is invalid: {e}"))?;
    let _power_update = state.power_updates.lock().unwrap();
    state.sched.lock().unwrap().ensure_restore_idle()?;

    #[cfg(mobile)]
    let native = tauri_plugin_android_audio::android_alarm_state(app)?;
    #[cfg(mobile)]
    let native_unreadable = native.saved_alarms_unreadable();
    #[cfg(mobile)]
    let recovery_alarms = if native_unreadable {
        None
    } else {
        Some(
            native
                .alarms
                .iter()
                .map(android_backup_alarm)
                .collect::<Result<Vec<Alarm>, _>>()?,
        )
    };
    #[cfg(desktop)]
    let recovery_alarms = None;

    let (restored, recovery_path) = state.store.restore_with(imported, recovery_alarms, |candidate, recovery_path| {
        state.sched.lock().unwrap().ensure_restore_idle().map_err(RestoreCallbackError::Rejected)?;
        #[cfg(mobile)]
        {
            let alarms = candidate.alarms.iter().map(|a| {
                serde_json::to_value(a).and_then(serde_json::from_value).map_err(|e| e.to_string())
            }).collect::<Result<Vec<tauri_plugin_android_audio::AlarmDefinition>, _>>()
                .map_err(RestoreCallbackError::Rejected)?;
            let stations = candidate.stations.iter().map(|s| tauri_plugin_android_audio::AlarmStation {
                id: s.id.clone(), name: s.name.clone(), url: s.url.clone(),
            }).collect();
            let payload = tauri_plugin_android_audio::SyncAlarmsPayload {
                alarms: Some(alarms), expected_revision: Some(native.revision), stations,
                backup_folder: candidate.settings.backup_folder.clone(),
            };
            let name = recovery_path.file_name().and_then(|name| name.to_str());
            let archive_name = if native_unreadable {
                Some(name.ok_or_else(|| RestoreCallbackError::Rejected("Invalid recovery file name".into()))?)
            } else {
                None
            };
            let rejection = tauri_plugin_android_audio::restore_android_backup_alarms(app, payload, archive_name)
                .map_err(|e| RestoreCallbackError::Unknown(format!(
                    "Could not confirm the Android alarm restore ({e}). Check your alarms before retrying. Recovery backup: {}",
                    recovery_path.display()
                )))?;
            if let Some(reason) = rejection {
                return Err(RestoreCallbackError::Rejected(format!("{reason}. Settings and alarms are unchanged.")));
            }
        }
        #[cfg(desktop)]
        let _ = (candidate, recovery_path);
        Ok(())
    }, |current, candidate| {
        let mut sched = state.sched.lock().unwrap();
        for alarm in &current.alarms { sched.cancel_pending(&alarm.id); }
        *current = candidate;
    })?;
    scheduler::refresh(app);
    let _ = app.emit("alarms-updated", ());
    let _ = app.emit("settings-updated", ());
    let _ = app.emit("storage-status-updated", state.store.storage_status());
    let raw_recovery_path = recovery_path
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(aerowave_core::backup::raw_recovery_name)
        .map(|_| recovery_path.to_string_lossy().into_owned());
    #[cfg(mobile)]
    let unreadable_native_recovery = native_unreadable.then_some(true);
    #[cfg(desktop)]
    let unreadable_native_recovery = None;
    Ok(BackupRestoreResult {
        data: restored,
        raw_recovery_path,
        unreadable_native_recovery,
    })
}
