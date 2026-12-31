//! Aerowave - internet radio player and alarm clock.
//!
//! The split of work: Rust owns the clock, the config file, folder scanning
//! and everything that has to keep working while the window is hidden. The
//! webview owns media playback and the face; native audio owns the emergency tone.

mod artwork_requests;
mod backup;
mod browse;
mod emergency_tone;
mod hls;
mod library;
mod power;
mod relay;
mod scheduler;
mod source_scan;
mod store;
mod stream;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::{CommandArg, CommandItem, InvokeError};
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(desktop)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[cfg(desktop)]
use tauri::webview::{PageLoadEvent, PageLoadPayload};
#[cfg(desktop)]
use tauri::WindowEvent;
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(all(desktop, not(windows)))]
use tauri_plugin_autostart::ManagerExt;
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;

use aerowave_core::sleep::{SleepAction, SleepSnapshot};
use aerowave_core::window_action::{Action as WindowAction, Requests as WindowActionRequests};
use backup::{
    create_backup, inspect_backup, read_backup_file, read_recovery_backup, restore_backup,
    save_backup_file,
};
use library::{FolderInfo, RecentTracks};
use scheduler::{FirePayload, NextAlarm};
use store::{Alarm, AppData, Settings, Station, Store};

pub struct AppState {
    pub emergency_tone: emergency_tone::EmergencyTone,
    pub store: Store,
    /// Whether `store` opened its file in the `data` folder beside the app.
    /// Fixed at startup, like the store's path.
    pub portable: bool,
    pub window_actions: Mutex<WindowActionRequests>,
    pub sched: Mutex<scheduler::SchedState>,
    /// Serialize alarm/settings changes with the final wake refresh before
    /// suspension, so a newly saved alarm cannot miss the native timer.
    pub power_updates: Mutex<()>,
    pub recent: Arc<RecentTracks>,
    pub scanner: source_scan::Scanner,
    /// None if the loopback listener would not bind. Playback then falls back
    /// to handing <audio> the station URL directly, which is what it did
    /// before the relay existed - fewer stations, but not none.
    pub relay: Mutex<Option<Arc<relay::Relay>>>,
    /// HLS sessions. Unlike the relay this needs no socket, so there is
    /// nothing to fail at startup and no Option to unwrap.
    pub hls: Arc<hls::Hls>,
}

impl<'de, R: tauri::Runtime> CommandArg<'de, R> for &'de AppState {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        State::<AppState>::from_command(command).map(|state| state.inner())
    }
}

/// Borrow the app handle owned by the IPC message for commands that finish
/// using it before returning a response.
#[derive(Clone, Copy)]
pub(crate) struct CommandApp<'a>(&'a AppHandle);

impl<'de> CommandArg<'de, tauri::Wry> for CommandApp<'de> {
    fn from_command(command: CommandItem<'de, tauri::Wry>) -> Result<Self, InvokeError> {
        Ok(Self(command.message.webview_ref().app_handle()))
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ConfigLocation {
    pub path: String,
    pub portable: bool,
    /// Set when the settings file was there but unusable, so the UI can say
    /// so rather than let a reset pass for a clean first run.
    pub load_error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrackPick {
    pub path: String,
    pub name: String,
    pub total: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalTime {
    at_ms: i64,
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
}

// ---------------------------------------------------------------- commands

// Android alarm delivery and document access use the Android plugin rather
// than the desktop scheduler or filesystem commands.
const DESKTOP_FEATURE_UNAVAILABLE: &str = "This desktop command is unavailable on Android. Use the native Android alarm, folder or playback command.";

fn require_desktop_feature() -> Result<(), String> {
    if cfg!(mobile) {
        Err(DESKTOP_FEATURE_UNAVAILABLE.into())
    } else {
        Ok(())
    }
}

#[tauri::command]
fn get_state(state: &AppState) -> AppData {
    state.store.snapshot()
}

/// Use the scheduler's OS timezone rules even when the webview's bundled
/// timezone database is older. Convert each instant, including future DST.
#[tauri::command]
fn local_time(at_ms: Option<i64>) -> Result<LocalTime, String> {
    let at_ms = at_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let time = aerowave_core::clock::local_time(&chrono::Local, at_ms)
        .ok_or_else(|| "that time is outside the supported date range".to_string())?;
    Ok(LocalTime {
        at_ms: time.at_ms,
        year: time.year,
        month: time.month,
        day: time.day,
        hour: time.hour,
        minute: time.minute,
        second: time.second,
    })
}

#[tauri::command]
fn save_stations(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    stations: Vec<Station>,
) -> Result<(), String> {
    let result = state.store.replace_stations(stations);
    let _ = app.emit("storage-status-updated", state.store.storage_status());
    result
}

#[tauri::command]
fn save_alarms(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    alarms: Vec<Alarm>,
) -> Result<(), String> {
    use aerowave_core::schedule::{skip_survives_edit, Recurrence};

    require_desktop_feature()?;
    let _power_update = state.power_updates.lock().unwrap();
    scheduler::ensure_power_idle(app)?;
    let result = state.store.update_checked_with(
        |candidate| {
            let mut alarms = alarms;
            for alarm in &mut alarms {
                let proposed = alarm.enabled.then_some(Recurrence {
                    hour: alarm.hour,
                    minute: alarm.minute,
                    days: &alarm.days,
                });
                alarm.skip_date = candidate
                    .alarms
                    .iter()
                    .find(|old| {
                        old.id == alarm.id
                            && skip_survives_edit(
                                old.enabled.then_some(Recurrence {
                                    hour: old.hour,
                                    minute: old.minute,
                                    days: &old.days,
                                }),
                                proposed,
                            )
                    })
                    .and_then(|old| old.skip_date.clone());
            }
            store::prepare_alarm_revisions(&candidate.alarms, &mut alarms)?;
            candidate.alarms = alarms;
            Ok(())
        },
        |current, candidate| {
            let previous: Vec<_> = current
                .alarms
                .iter()
                .map(|a| (a.id.as_str(), a.enabled))
                .collect();
            let next: Vec<_> = candidate
                .alarms
                .iter()
                .map(|a| (a.id.as_str(), a.enabled))
                .collect();
            let cancelled = aerowave_core::schedule::cancelled_alarms(&previous, &next);
            let mut sched = state.sched.lock().unwrap();
            *current = candidate;
            for id in cancelled {
                let occurrence = sched.ring_generation;
                sched.cancel_pending(&id);
                if sched.ringing.is_none() {
                    state.emergency_tone.stop(occurrence);
                }
            }
        },
    );
    let _ = app.emit("storage-status-updated", state.store.storage_status());
    result?;
    scheduler::refresh(app);
    let _ = app.emit("alarms-updated", ());
    Ok(())
}

#[tauri::command]
fn alarm_occurrences(
    CommandApp(app): CommandApp<'_>,
) -> Result<Vec<scheduler::AlarmOccurrence>, String> {
    require_desktop_feature()?;
    Ok(scheduler::alarm_occurrences(app))
}

#[tauri::command]
fn skip_alarm(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    id: &str,
    skip: bool,
    expected_at_ms: i64,
) -> Result<Vec<Alarm>, String> {
    require_desktop_feature()?;
    let _power_update = state.power_updates.lock().unwrap();
    scheduler::ensure_power_idle(app)?;
    let mut saved = Vec::new();
    let result = state.store.update_checked_with(
        |candidate| {
            let alarm = candidate
                .alarms
                .iter_mut()
                .find(|alarm| alarm.id == id)
                .ok_or_else(|| "That alarm is no longer saved".to_string())?;
            if !alarm.enabled || alarm.days.is_empty() {
                return Err("Only enabled repeating alarms can skip an occurrence".into());
            }
            alarm.skip_date = aerowave_core::schedule::skip_change(
                aerowave_core::schedule::Recurrence {
                    hour: alarm.hour,
                    minute: alarm.minute,
                    days: &alarm.days,
                },
                alarm.skip_date.as_deref(),
                &chrono::Local::now(),
                skip,
                expected_at_ms,
                |key| state.sched.lock().unwrap().fired_at_key(id, key),
            )
            .map_err(str::to_string)?;
            Ok(())
        },
        |current, candidate| {
            saved.clone_from(&candidate.alarms);
            *current = candidate;
        },
    );
    let _ = app.emit("storage-status-updated", state.store.storage_status());
    result?;
    scheduler::refresh(app);
    let _ = app.emit("alarms-updated", ());
    Ok(saved)
}

#[tauri::command]
fn save_settings(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    mut settings: Settings,
    explicit_autostart: Option<bool>,
) -> Result<Option<bool>, String> {
    let _power_update = state.power_updates.lock().unwrap();
    scheduler::ensure_power_idle(app)?;
    settings.start_with_windows =
        cfg!(desktop) && explicit_autostart.unwrap_or(settings.start_with_windows);
    #[cfg(mobile)]
    {
        settings.wake_for_alarms = false;
        settings.minimize_to_tray = false;
    }
    #[cfg(desktop)]
    let want_autostart = settings.start_with_windows;
    let result = state.store.update_with(
        |candidate| candidate.settings = settings,
        |current, candidate| {
            // An explicit Off must clear the old snooze hold even if another save
            // enables wake again before the scheduler's next tick.
            let mut sched = state.sched.lock().unwrap();
            let wake_enabled = candidate.settings.wake_for_alarms;
            *current = candidate;
            sched.set_wake_enabled(wake_enabled);
        },
    );
    let _ = app.emit("storage-status-updated", state.store.storage_status());
    result?;
    #[cfg(desktop)]
    {
        scheduler::refresh(app);
        // Settings are already saved if startup integration fails.
        sync_autostart(app, state, want_autostart, explicit_autostart)?;
        let saved_autostart = state.store.data.lock().unwrap().settings.start_with_windows;
        Ok((saved_autostart != want_autostart).then_some(saved_autostart))
    }
    #[cfg(mobile)]
    Ok(None)
}

/// What Windows would actually run at logon, and whether the user has said no
/// to it outside this app.
#[cfg(windows)]
mod logon {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
    use winreg::RegKey;

    const RUN: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    const APPROVED: &str =
        r"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    const VALUE: &str = "Aerowave";

    /// The command line in the Run key, if there is one.
    pub fn entry() -> Option<String> {
        RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(RUN)
            .ok()?
            .get_value::<String, _>(VALUE)
            .ok()
    }

    /// Task Manager and Settings > Startup record their override here; an odd
    /// first byte means the user switched it off.
    pub fn switched_off_by_user() -> bool {
        RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(APPROVED)
            .ok()
            .and_then(|k| k.get_raw_value(VALUE).ok())
            .and_then(|v| v.bytes.first().copied())
            .is_some_and(|b| b % 2 == 1)
    }

    /// Write the logon entry ourselves, quoted.
    ///
    /// tauri-plugin-autostart writes it unquoted with the argument appended -
    /// `C:\Aero Space Test\aerowave.exe --minimized`. Windows parses that
    /// left to right, trying `C:\Aero.exe`, then `C:\Aero Space.exe`, before
    /// reaching the real one: if any earlier candidate exists it launches that
    /// instead, and if none does it only works by falling through. Quoting
    /// removes the ambiguity, and this is a feature whose failure mode is an
    /// alarm clock that never starts.
    pub fn enable_for_this_exe() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("cannot find this exe: {e}"))?;
        let value = format!("\"{}\" --minimized", exe.display());
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER)
            .create_subkey(RUN)
            .map_err(|e| format!("cannot open the Run key: {e}"))?;
        key.set_value(VALUE, &value)
            .map_err(|e| format!("cannot write the Run entry: {e}"))?;
        Ok(value)
    }

    /// Remove it. Already gone counts as success.
    pub fn disable() -> Result<(), String> {
        let removed = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(RUN, KEY_SET_VALUE)
            .and_then(|key| key.delete_value(VALUE));
        aerowave_core::settings::finish_disabling_autostart(removed, clear_override)
    }

    /// Drop that override, so the app's own toggle is the only truth again.
    pub fn clear_override() -> Result<(), String> {
        let key = match RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(APPROVED, KEY_SET_VALUE)
        {
            Ok(key) => key,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(format!("cannot open startup approval: {e}")),
        };
        match key.delete_value(VALUE) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("cannot clear startup override: {e}")),
        }
    }

    /// Does the entry point at the copy that is running now? A portable copy
    /// that has been moved leaves one pointing at nothing.
    pub fn entry_is_this_exe() -> bool {
        let (Some(entry), Ok(exe)) = (entry(), std::env::current_exe()) else {
            return false;
        };
        aerowave_core::settings::autostart_command_runs(&entry, &exe.to_string_lossy())
    }
}

/// Bring the logon entry in line with the toggle.
///
/// `auto-launch`'s `is_enabled()` is a single bit and cannot separate "no
/// entry", "an entry pointing at a copy that has since moved" and "the user
/// switched it off in Task Manager". That matters twice over: a moved
/// portable copy would keep an entry that launches nothing while SETUP still
/// reads ON, and settings are written on every volume nudge, so acting on a
/// bare mismatch would quietly overturn the user's own choice every time.
#[cfg(windows)]
fn sync_autostart(
    _app: &AppHandle,
    state: &AppState,
    want: bool,
    explicit: Option<bool>,
) -> Result<(), String> {
    use aerowave_core::settings::{autostart_action, AutostartAction};
    let result = match autostart_action(
        want,
        explicit,
        logon::entry_is_this_exe(),
        logon::switched_off_by_user(),
    ) {
        AutostartAction::Enable => logon::enable_for_this_exe().and_then(|_| {
            if explicit == Some(true) {
                logon::clear_override()
            } else {
                Ok(())
            }
        }),
        AutostartAction::ReflectDisabled => {
            // Present, correct, and disabled outside the app. That is the
            // user's decision; make our toggle agree rather than fight it.
            state
                .store
                .update(|d| d.settings.start_with_windows = false)
        }
        AutostartAction::Disable => logon::disable(),
        AutostartAction::Keep => Ok(()),
    };

    result.map_err(|e| format!("settings saved, but start-with-Windows failed: {e}"))
}

#[cfg(all(desktop, not(windows)))]
fn sync_autostart(
    app: &AppHandle,
    _state: &AppState,
    want: bool,
    _explicit: Option<bool>,
) -> Result<(), String> {
    let manager = app.autolaunch();
    let enabled = manager
        .is_enabled()
        .map_err(|e| format!("settings saved, but start-at-login status could not be read: {e}"))?;
    if enabled == want {
        return Ok(());
    }
    let result = if want {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|e| format!("settings saved, but start-at-login failed: {e}"))
}

/// Open the folder picker. Async so the dialog does not block the main
/// thread; the callback hands the answer back over a channel.
#[tauri::command]
#[cfg(desktop)]
async fn pick_folder(app: AppHandle) -> Result<Option<FolderInfo>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file();
    // Owned by the main window, so the picker is modal to the app and cannot
    // end up behind it - an unowned dialog is a stray top-level window, and
    // whatever the user does next can bury it.
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.pick_folder(move |chosen| {
        let _ = tx.send(chosen);
    });
    let Some(chosen) = rx.await.map_err(|_| "Folder picker closed unexpectedly")? else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|e| format!("Could not use the chosen folder: {e}"))?;
    let path = path.to_string_lossy().to_string();
    let files = scan_folder(&app.state::<AppState>(), &path).await?;
    Ok(Some(folder_info_from_files(path, &files)))
}

#[tauri::command]
#[cfg(mobile)]
fn pick_folder() -> Option<FolderInfo> {
    None
}

async fn scan_folder(state: &AppState, path: &str) -> Result<Vec<std::path::PathBuf>, String> {
    let result = state.scanner.scan(std::path::PathBuf::from(path))?;
    tokio::time::timeout(std::time::Duration::from_secs(5), result)
        .await
        .map_err(|_| "folder scan took too long".to_string())?
        .map_err(|_| "folder scanner stopped".to_string())?
}

fn folder_info_from_files(path: String, files: &[std::path::PathBuf]) -> FolderInfo {
    let sample = files
        .iter()
        .take(6)
        .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
        .collect();
    FolderInfo {
        path,
        count: files.len(),
        sample,
    }
}

async fn pick_track(
    app: &AppHandle,
    state: &AppState,
    path: &str,
    backup: bool,
) -> Result<source_scan::Pick, String> {
    let app = app.clone();
    let result = state.scanner.pick(
        std::path::PathBuf::from(path),
        None,
        state.recent.clone(),
        backup,
        move |track| {
            app.asset_protocol_scope()
                .allow_file(track)
                .map_err(|e| e.to_string())
        },
    )?;
    tokio::time::timeout(std::time::Duration::from_secs(5), result)
        .await
        .map_err(|_| "folder scan took too long".to_string())?
        .map_err(|_| "folder scanner stopped".to_string())??
        .ok_or_else(|| "no playable audio files in that folder".to_string())
}

#[tauri::command]
async fn folder_info(state: State<'_, AppState>, path: String) -> Result<FolderInfo, String> {
    let files = scan_folder(&state, &path).await?;
    Ok(folder_info_from_files(path, &files))
}

/// Pick one random file out of a folder and open it to the asset protocol.
#[tauri::command]
async fn random_track(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<TrackPick, String> {
    require_desktop_feature()?;
    let picked = pick_track(&app, &state, &path, false).await?;
    let track = picked.path;
    let total = picked.total;
    state.recent.remember(&track, total);
    Ok(TrackPick {
        name: track
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        path: track.to_string_lossy().to_string(),
        total,
    })
}

/// A readiness check must not consume the shuffle history used by real listening.
#[tauri::command]
async fn preview_track(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<TrackPick, String> {
    require_desktop_feature()?;
    let picked = pick_track(&app, &state, &path, false).await?;
    Ok(TrackPick {
        name: picked
            .path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        path: picked.path.to_string_lossy().to_string(),
        total: picked.total,
    })
}

/// A random track from the backup folder - what the webview reaches for when
/// a stream will not play.
#[tauri::command]
async fn backup_track(app: AppHandle, state: State<'_, AppState>) -> Result<TrackPick, String> {
    require_desktop_feature()?;
    let folder = state
        .store
        .data
        .lock()
        .unwrap()
        .settings
        .backup_folder
        .clone()
        .ok_or_else(|| "no backup folder set".to_string())?;
    let picked = pick_track(&app, &state, &folder, true)
        .await
        .map_err(|e| format!("Could not pick a track from the backup folder ({folder}): {e}"))?;
    let track = picked.path;
    state.recent.remember(&track, picked.total);
    Ok(TrackPick {
        name: track
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        path: track.to_string_lossy().to_string(),
        total: picked.total,
    })
}

/// Open an HLS session for `url` and hand back the base the webview's loader
/// should build its requests on. See `hls.rs` for why HLS does not go through
/// the loopback relay the way ordinary audio does.
#[tauri::command]
fn hls_session(state: &AppState, url: &str) -> Option<String> {
    state
        .hls
        .open(url)
        .map(|session| format!("{HLS_ORIGIN}/{session}"))
}

#[tauri::command]
fn hls_close(state: &AppState, session: &str) {
    state.hls.close(session);
}

/// Serve one playlist or segment to hls.js.
///
/// The path holds the session, and `u` carries the absolute upstream URL in
/// base64url. This preserves signed segment query strings byte for byte and
/// keeps them distinct from our own parameters.
///
/// CORS is named exactly rather than starred: this answers our own webview and
/// nothing else should be asking.
async fn hls_response(
    hls: &Arc<hls::Hls>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use base64::Engine;

    let reply = |status: u16, body: Vec<u8>, content_type: &str, final_url: &str| {
        let mut builder = tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", content_type)
            .header("Cache-Control", "no-store")
            .header("Access-Control-Allow-Origin", WEBVIEW_ORIGIN)
            .header("Access-Control-Allow-Headers", "Range")
            .header("Access-Control-Expose-Headers", "X-Aerowave-Final");
        if !final_url.is_empty() {
            builder = builder.header("X-Aerowave-Final", final_url);
        }
        builder.body(body).unwrap_or_else(|_| {
            tauri::http::Response::builder()
                .status(500)
                .body(Vec::new())
                .unwrap()
        })
    };

    if request.method() == tauri::http::Method::OPTIONS {
        return reply(204, Vec::new(), "text/plain", "");
    }
    if request.method() != tauri::http::Method::GET {
        return reply(405, Vec::new(), "text/plain", "");
    }

    let uri = request.uri();
    let session = uri.path().trim_start_matches('/').to_string();
    let query: HashMap<String, String> = uri
        .query()
        .unwrap_or("")
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();

    let Some(encoded) = query.get("u") else {
        return reply(400, b"no url".to_vec(), "text/plain", "");
    };
    let Ok(raw) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(encoded) else {
        return reply(400, b"bad url encoding".to_vec(), "text/plain", "");
    };
    let Ok(url) = String::from_utf8(raw) else {
        return reply(400, b"bad url encoding".to_vec(), "text/plain", "");
    };
    let range = query.get("r").and_then(|r| {
        let (start, end) = r.split_once('-')?;
        Some((start.parse().ok()?, end.parse().ok()?))
    });

    match hls.fetch(&session, &url, range).await {
        Ok(got) => {
            let content_type = got.content_type.clone();
            let final_url = got.final_url.clone();
            reply(got.status, got.body, &content_type, &final_url)
        }
        Err(e) => {
            eprintln!("aerowave hls: {e}");
            reply(502, e.into_bytes(), "text/plain", "")
        }
    }
}

/// A now-playing title, and the station it belongs to.
///
/// The URL is carried because a relay connection outlives by a moment the
/// station that opened it, and the front end has to be able to tell a late
/// title from a current one.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IcyTitle<'a> {
    url: &'a str,
    title: &'a str,
    position: Option<relay::TitlePosition>,
    relay_url: &'a str,
    connection_id: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RelaySourceEvent<'a> {
    relay_url: &'a str,
    station_url: &'a str,
    connection_id: u64,
    #[serde(flatten)]
    info: &'a stream::StreamInfo,
}

/// Hand back a loopback URL that plays `url`, or None when the relay is not
/// running. See `relay.rs` for why a station is worth relaying at all.
#[tauri::command]
fn relay_url(state: &AppState, url: &str, quiet: Option<bool>) -> Option<String> {
    let relay = state.relay.lock().unwrap();
    relay.as_ref().map(|relay| {
        if quiet == Some(true) {
            relay.quiet_route(url)
        } else {
            relay.route(url)
        }
    })
}

/// Release a prepared load that never reached the media element.
#[tauri::command]
fn relay_close(state: &AppState, relay_url: &str) {
    if let Some(relay) = state.relay.lock().unwrap().as_ref() {
        relay.close_prepared(relay_url);
    }
}

#[cfg(target_os = "linux")]
#[tauri::command]
fn media_artwork_url(state: &AppState, picture: Option<&str>) -> Option<String> {
    let relay = state.relay.lock().unwrap().clone()?;
    relay.media_artwork_url(picture)
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn media_artwork_url(_picture: Option<&str>) -> Option<String> {
    None
}

/// `WebKitGTK` cannot stream media from Tauri's asset protocol. Only files
/// already granted to that protocol may receive a loopback playback token.
#[cfg(target_os = "linux")]
#[tauri::command]
fn local_file_url(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
    path: &str,
) -> Result<Option<String>, String> {
    let scope = app.asset_protocol_scope();
    if !scope.is_allowed(path) {
        return Err("audio file has not been granted access".to_string());
    }
    let path =
        std::fs::canonicalize(path).map_err(|e| format!("could not locate audio file: {e}"))?;
    if !scope.is_allowed(&path) {
        return Err("audio file has not been granted access".to_string());
    }
    let relay = state.relay.lock().unwrap();
    let relay = relay
        .as_ref()
        .ok_or_else(|| "local audio relay is not available".to_string())?;
    relay.route_file(&path).map(Some)
}

#[cfg(not(target_os = "linux"))]
#[tauri::command]
fn local_file_url(_path: &str) -> Option<String> {
    None
}

/// Embedded artwork for a file the shuffle picker has already granted.
/// Metadata parsing does blocking file I/O, so keep it off the async runtime.
#[tauri::command]
#[cfg(desktop)]
async fn track_artwork(app: AppHandle, path: String) -> Result<Vec<String>, String> {
    if !app.asset_protocol_scope().is_allowed(&path) {
        return Err("audio file has not been granted access".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let path =
            std::fs::canonicalize(path).map_err(|e| format!("could not locate audio file: {e}"))?;
        if !app.asset_protocol_scope().is_allowed(&path) {
            return Err("audio file has not been granted access".to_string());
        }
        Ok(library::track_artwork(&path))
    })
    .await
    .map_err(|e| format!("artwork reader stopped unexpectedly: {e}"))?
}

#[tauri::command]
#[cfg(mobile)]
fn track_artwork(_path: &str) -> Vec<String> {
    Vec::new()
}

#[tauri::command]
async fn probe_stream(
    state: State<'_, AppState>,
    url: String,
    want_title: bool,
    // Optional so the call sites that do not care keep deserializing. Set by
    // the now-playing poll, which already holds a direct URL.
    skip_resolve: Option<bool>,
    prepare_relay: Option<bool>,
    quiet: Option<bool>,
    skip_urls: Option<Vec<String>>,
) -> Result<stream::StreamInfo, String> {
    if prepare_relay == Some(true) {
        let relay = state.relay.lock().unwrap().clone();
        let skip_urls = skip_urls.unwrap_or_default();
        let mut prepared = stream::prepare(&url, &skip_urls).await?;
        if let (Some(relay), Some(source)) = (relay, prepared.relay) {
            prepared.info.relay_url =
                Some(relay.route_prepared(&url, quiet == Some(true), source, skip_urls));
        }
        #[cfg(windows)]
        if let Some(manifest) = prepared.manifest {
            prepared.info.hls_base = state
                .hls
                .open_prepared(manifest)
                .map(|session| format!("{HLS_ORIGIN}/{session}"));
        }
        return Ok(prepared.info);
    }
    stream::probe(&url, want_title, skip_resolve.unwrap_or(false)).await
}

/// Search the radio-browser.info directory of public stations.
///
/// Async, and off the store entirely: a mirror having a slow morning must
/// not hold up the clock, and a search changes nothing that is saved.
#[tauri::command]
async fn browse_stations(query: browse::Query) -> Result<browse::Page, String> {
    browse::search(query).await
}

/// The countries the directory has stations in, for the browse filter.
#[tauri::command]
async fn browse_countries() -> Result<Vec<browse::Country>, String> {
    browse::countries().await
}

/// The genres worth filtering by, for the same pair of dropdowns.
#[tauri::command]
async fn browse_tags() -> Result<Vec<browse::Tag>, String> {
    browse::tags().await
}

/// A station's own artwork, as a data URL the orb can wear.
///
/// Fetched here rather than by the webview because the content security
/// policy allows it no remote images, and because a texture uploaded to WebGL
/// has to be same-origin or CORS-cleared, which a broadcaster's logo host
/// will not be.
#[tauri::command]
async fn station_logo(
    url: String,
    thumbnail_id: Option<String>,
) -> Result<String, browse::LogoFailure> {
    let work = browse::logo(&url);
    match thumbnail_id {
        Some(id) => artwork_requests::for_id(&id)
            .run(id, work)
            .await
            .map_err(browse::LogoFailure::retryable)?,
        None => work.await,
    }
}

/// Look a station's artwork up in the directory, for one saved without any.
///
/// Only matching stream identities are accepted. Failed image decodes can be
/// excluded on the next attempt without confusing an outage with absent art.
#[tauri::command]
async fn station_art(
    url: String,
    resolved_url: Option<String>,
    excluded_urls: Option<Vec<String>>,
    thumbnail_id: Option<String>,
) -> Result<Option<browse::Art>, String> {
    let excluded_urls = excluded_urls.unwrap_or_default();
    let work = browse::art(&url, resolved_url.as_deref().unwrap_or(""), &excluded_urls);
    match thumbnail_id {
        Some(id) => artwork_requests::for_id(&id).run(id, work).await?,
        None => work.await,
    }
}

#[tauri::command]
fn cancel_station_thumbnail(thumbnail_id: &str) {
    artwork_requests::for_id(thumbnail_id).cancel(thumbnail_id);
}

/// What one filter leaves available to the other: the genres in a country, or
/// the countries carrying a genre. Costly enough that the webview asks only
/// when a filter changes.
#[tauri::command]
async fn browse_facets(query: browse::Query) -> Result<browse::Facets, String> {
    browse::facets(query).await
}

#[tauri::command]
fn next_alarm(CommandApp(app): CommandApp<'_>) -> Option<NextAlarm> {
    if cfg!(mobile) {
        None
    } else {
        scheduler::next_alarm(app)
    }
}

#[tauri::command]
fn set_sleep_timer(
    CommandApp(app): CommandApp<'_>,
    minutes: u32,
    action: SleepAction,
) -> Result<SleepSnapshot, String> {
    require_desktop_feature()?;
    scheduler::set_sleep_timer(app, minutes, action)
}

#[tauri::command]
fn cancel_sleep_timer(CommandApp(app): CommandApp<'_>) -> Result<SleepSnapshot, String> {
    scheduler::cancel_sleep_timer(app)
}

#[tauri::command]
fn get_sleep_timer(CommandApp(app): CommandApp<'_>) -> SleepSnapshot {
    scheduler::sleep_snapshot(app)
}

#[tauri::command]
fn power_status(CommandApp(app): CommandApp<'_>) -> scheduler::PowerStatus {
    scheduler::power_status(app)
}

/// Ring an alarm right now, to hear what it will sound like.
///
/// Takes the alarm by value rather than by id deliberately. Looking it up
/// meant the UI had to save the edit first, which armed the edited time the
/// moment TEST was pressed and left CANCEL with nothing to undo. Resolving
/// the source from the passed alarm gives the same answer the real ring will
/// get, without touching the stored copy.
#[tauri::command]
async fn test_alarm(app: AppHandle, alarm: Alarm) -> Result<FirePayload, String> {
    require_desktop_feature()?;
    scheduler::test_alarm(&app, alarm).await
}

#[tauri::command]
fn dismiss_test_alarm(
    CommandApp(app): CommandApp<'_>,
    alarm_id: &str,
    occurrence_id: &str,
) -> Result<(), String> {
    let occurrence = occurrence_id
        .parse::<u64>()
        .map_err(|_| "Invalid alarm occurrence")?;
    scheduler::dismiss_test(app, alarm_id, occurrence)
}

#[tauri::command]
fn snooze_alarm(
    CommandApp(app): CommandApp<'_>,
    alarm_id: &str,
    occurrence_id: &str,
    minutes: u32,
    automatic: Option<bool>,
) -> Result<i64, String> {
    require_desktop_feature()?;
    let state = app.state::<AppState>();
    let _power_update = state.power_updates.lock().unwrap();
    scheduler::ensure_power_idle(app)?;
    let occurrence = occurrence_id
        .parse()
        .map_err(|_| "Invalid alarm occurrence")?;
    scheduler::snooze(
        app,
        alarm_id,
        occurrence,
        minutes,
        automatic.unwrap_or(false),
    )
}

#[tauri::command]
fn dismiss_alarm(
    CommandApp(app): CommandApp<'_>,
    alarm_id: &str,
    occurrence_id: &str,
    automatic: Option<bool>,
) -> Result<(), String> {
    let occurrence = occurrence_id
        .parse()
        .map_err(|_| "Invalid alarm occurrence")?;
    scheduler::dismiss(app, alarm_id, occurrence, automatic.unwrap_or(false))
}

/// The native audio worker is allowed to sound only for the current ring.
/// Validation and enqueueing share the scheduler lock with Dismiss/Snooze.
#[tauri::command]
async fn start_emergency_tone(
    app: AppHandle,
    alarm_id: String,
    occurrence_id: String,
) -> Result<(), String> {
    require_desktop_feature()?;
    let occurrence = occurrence_id
        .parse::<u64>()
        .map_err(|_| "Invalid alarm occurrence")?;
    let reply = {
        let state = app.state::<AppState>();
        let mut sched = state.sched.lock().unwrap();
        let payload = sched
            .payload
            .as_ref()
            .filter(|payload| {
                sched.ringing.as_deref() == Some(alarm_id.as_str())
                    && sched.ring_generation == occurrence
                    && payload.alarm_id == alarm_id
            })
            .ok_or("That alarm is no longer ringing")?;
        let reply = state.emergency_tone.start(occurrence, payload.volume)?;
        // A reload during a slow device open must restore this fallback,
        // rather than starting the failed media in parallel with the tone.
        if let Some(payload) = &mut sched.payload {
            payload.kind = "tone".into();
        }
        reply
    };
    let result = match tokio::time::timeout(std::time::Duration::from_secs(5), reply).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("The native emergency audio worker stopped".into()),
        Err(_) => Err("The audio output did not open within five seconds".into()),
    };
    if let Err(error) = result {
        app.state::<AppState>().emergency_tone.stop(occurrence);
        return Err(error);
    }
    let state = app.state::<AppState>();
    let mut sched = state.sched.lock().unwrap();
    if sched.ringing.as_deref() != Some(alarm_id.as_str()) || sched.ring_generation != occurrence {
        return Err("That alarm is no longer ringing".into());
    }
    if let Some(payload) = &mut sched.payload {
        payload.kind = "tone".into();
    }
    Ok(())
}

#[tauri::command]
fn set_emergency_tone_volume(
    state: &AppState,
    alarm_id: &str,
    occurrence_id: &str,
    volume: f64,
) -> Result<(), String> {
    require_desktop_feature()?;
    let occurrence = occurrence_id
        .parse::<u64>()
        .map_err(|_| "Invalid alarm occurrence")?;
    let mut sched = state.sched.lock().unwrap();
    if sched.ringing.as_deref() != Some(alarm_id) || sched.ring_generation != occurrence {
        return Err("That alarm is no longer ringing".into());
    }
    let volume = f64::from(aerowave_core::emergency_tone::volume(volume));
    if let Some(payload) = &mut sched.payload {
        payload.volume = volume;
    }
    state.emergency_tone.set_volume(occurrence, volume)
}

#[tauri::command]
fn fade_emergency_tone(
    state: &AppState,
    alarm_id: &str,
    occurrence_id: &str,
    milliseconds: u64,
) -> Result<(), String> {
    require_desktop_feature()?;
    let occurrence = occurrence_id
        .parse::<u64>()
        .map_err(|_| "Invalid alarm occurrence")?;
    let sched = state.sched.lock().unwrap();
    if sched.ringing.as_deref() != Some(alarm_id) || sched.ring_generation != occurrence {
        return Err("That alarm is no longer ringing".into());
    }
    state.emergency_tone.fade(occurrence, milliseconds)
}

#[tauri::command]
#[cfg(desktop)]
fn window_render_visible(CommandApp(app): CommandApp<'_>) -> Result<bool, String> {
    read_window_visibility(app)
}

#[cfg(desktop)]
fn read_window_visibility(app: &AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or("The main window is unavailable")?;
    Ok(window.is_visible().map_err(|error| error.to_string())?
        && !window.is_minimized().map_err(|error| error.to_string())?)
}

#[cfg(mobile)]
#[tauri::command]
fn window_render_visible() -> bool {
    true
}

#[tauri::command]
#[cfg(desktop)]
fn hide_window(CommandApp(app): CommandApp<'_>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
        emit_render_visibility(app);
    }
}

#[cfg(mobile)]
#[tauri::command]
fn hide_window() {}

#[cfg(desktop)]
pub(crate) fn emit_render_visibility(app: &AppHandle) {
    // Native getters wait on the UI thread. The alarm clock can call this while
    // holding its state lock, so enqueue the read instead of blocking that clock.
    let emitter = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(visible) = read_window_visibility(&emitter) {
            let _ = emitter.emit("window-render-visibility", visible);
        }
    });
}

#[tauri::command]
fn quit_app(CommandApp(app): CommandApp<'_>) {
    #[cfg(desktop)]
    queue_window_action(app, WindowAction::Quit);
    #[cfg(mobile)]
    app.exit(0);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowActionRequest {
    request_id: String,
    action: WindowAction,
}

#[cfg(desktop)]
fn finish_window_action(app: &AppHandle, action: WindowAction) {
    let to_tray = action == WindowAction::Close
        && app
            .state::<AppState>()
            .store
            .data
            .lock()
            .unwrap()
            .settings
            .minimize_to_tray;
    if to_tray {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
            emit_render_visibility(app);
        }
    } else {
        app.exit(0);
    }
}

#[cfg(desktop)]
fn queue_window_action(app: &AppHandle, action: WindowAction) {
    let request = app
        .state::<AppState>()
        .window_actions
        .lock()
        .unwrap()
        .begin(action);
    let Some(request) = request else { return };
    let _ = app.emit(
        "window-action-requested",
        WindowActionRequest {
            request_id: request.id.to_string(),
            action: request.action,
        },
    );
    // A loading or unresponsive webview must not make native Quit unusable.
    // Once it acknowledges, only a completed settings save may close the app.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        let state = app.state::<AppState>();
        let mut requests = state.window_actions.lock().unwrap();
        if let Some(action) = requests.fallback(request.id) {
            finish_window_action(&app, action);
        }
    });
}

#[tauri::command]
#[cfg(desktop)]
fn request_window_action(CommandApp(app): CommandApp<'_>, action: WindowAction) {
    queue_window_action(app, action);
}

#[tauri::command]
#[cfg(mobile)]
fn request_window_action(_action: WindowAction) -> Result<(), String> {
    Err(DESKTOP_FEATURE_UNAVAILABLE.into())
}

#[tauri::command]
fn acknowledge_window_action(state: &AppState, request_id: &str) -> bool {
    request_id
        .parse()
        .is_ok_and(|id| state.window_actions.lock().unwrap().acknowledge(id))
}

#[tauri::command]
fn complete_window_action(CommandApp(app): CommandApp<'_>, request_id: &str, saved: bool) {
    let Ok(id) = request_id.parse() else {
        return;
    };
    let state = app.state::<AppState>();
    // Keep the native action inside the request's commit boundary, so a
    // newer Quit cannot be accepted before an older Close is dispatched.
    let mut requests = state.window_actions.lock().unwrap();
    #[cfg(desktop)]
    if let Some(action) = requests.complete(id, saved) {
        finish_window_action(app, action);
    }
    #[cfg(mobile)]
    requests.complete(id, saved);
}

// ------------------------------------------------------------------- setup

#[cfg(desktop)]
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Aerowave", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop playback", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &stop, &sep, &quit])?;

    TrayIconBuilder::with_id("aerowave-tray")
        .icon(app.default_window_icon().cloned().expect("bundled icon"))
        .tooltip("Aerowave")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => surface(app),
            "stop" => {
                let _ = app.emit("tray-stop", ());
            }
            "quit" => queue_window_action(app, WindowAction::Quit),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                surface(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(desktop)]
fn surface(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        emit_render_visibility(app);
    }
}

/// Tells the UI where its settings live, and whether this is a portable copy.
#[tauri::command]
fn config_location(state: &AppState) -> ConfigLocation {
    ConfigLocation {
        path: state.store.path().to_string_lossy().to_string(),
        portable: state.portable,
        load_error: state.store.load_error(),
    }
}

#[tauri::command]
fn get_storage_status(state: &AppState) -> store::StorageStatus {
    state.store.storage_status()
}

#[tauri::command]
fn retry_settings_storage(
    CommandApp(app): CommandApp<'_>,
    state: &AppState,
) -> Result<AppData, String> {
    require_desktop_feature()?;
    let _power_update = state.power_updates.lock().unwrap();
    let result = if state.store.storage_status().writes_blocked {
        state.sched.lock().unwrap().ensure_restore_idle()?;
        state
            .store
            .retry_load_with(|current, candidate| *current = candidate)
    } else {
        state
            .store
            .retry_completions()
            .map(|_| state.store.snapshot())
    };
    scheduler::refresh(app);
    let _ = app.emit("storage-status-updated", state.store.storage_status());
    if result.is_ok() {
        let _ = app.emit("settings-updated", ());
        let _ = app.emit("alarms-updated", ());
    }
    result
}

/// Whatever is ringing right now, if anything.
///
/// The scheduler starts ticking in `setup`, seconds before the webview has
/// finished loading and registered its `alarm-fire` listener - and an event
/// emitted with nobody listening is dropped, while the tick has already
/// written the minute into `fired` so it never retries. The page therefore
/// asks on boot rather than trusting it was listening in time. Nothing
/// ringing is also the moment to undo a previous ring's always-on-top, which
/// otherwise only `dismiss` and `snooze` clear.
#[tauri::command]
fn pending_alarm(CommandApp(app): CommandApp<'_>) -> Option<FirePayload> {
    if cfg!(mobile) {
        return None;
    }
    let state = app.state::<AppState>();
    let sched = state.sched.lock().unwrap();
    if sched.ringing.is_some() {
        return sched.pending_payload();
    }
    drop(sched);
    {
        #[cfg(desktop)]
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_always_on_top(false);
        }
    }
    None
}

// Tauri maps custom protocols onto HTTP hosts on Windows. WebKit uses the
// schemes directly, so both the loader URL and its CORS reply must match.
#[cfg(any(windows, target_os = "android"))]
const WEBVIEW_ORIGIN: &str = "http://tauri.localhost";
#[cfg(not(any(windows, target_os = "android")))]
const WEBVIEW_ORIGIN: &str = "tauri://localhost";
#[cfg(any(windows, target_os = "android"))]
const HLS_ORIGIN: &str = "http://awhls.localhost";
#[cfg(not(any(windows, target_os = "android")))]
const HLS_ORIGIN: &str = "awhls://localhost";

#[cfg(target_os = "linux")]
fn allow_relay_artwork(context: &mut tauri::Context<tauri::Wry>, port: u16) {
    use tauri::utils::config::{Csp, CspDirectiveSources};

    let origin = format!("http://127.0.0.1:{port}");
    let security = &mut context.config_mut().app.security;
    for policy in [&mut security.csp, &mut security.dev_csp]
        .into_iter()
        .flatten()
    {
        let mut directives: HashMap<String, CspDirectiveSources> = policy.clone().into();
        if let Some(images) = directives.get_mut("img-src") {
            images.push(&origin);
            *policy = Csp::from(directives);
        }
    }
}

fn configure_portable_webview() {
    // A portable copy keeps the webview's cache in the app directory too,
    // rather than leaving it behind in the user profile. WebView2 reads this
    // before the environment is created, so it has to be set first thing.
    if let Some(data) = store::portable_data_dir() {
        let webview = data.join("webview");
        if std::fs::create_dir_all(&webview).is_ok() {
            std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &webview);
        }
    }
}

fn spawn_relay(
    handle: AppHandle,
    #[cfg(target_os = "linux")] relay_listener: std::io::Result<std::net::TcpListener>,
) {
    // Start serving on the async runtime. The Linux socket already
    // reserves the port named in the webview's image policy.
    tauri::async_runtime::spawn(async move {
        // The relay reads now-playing titles off the connection that
        // is already playing, and knows nothing about Tauri; this is
        // how they reach the window.
        let emitter = handle.clone();
        let on_event: relay::EventSink = Arc::new(move |event| match event {
            relay::RelayEvent::Title {
                relay_url,
                station_url,
                connection_id,
                title,
                position,
            } => {
                #[cfg(target_os = "android")]
                tauri_plugin_android_audio::update_stream_title(
                    &emitter,
                    station_url.to_string(),
                    title.to_string(),
                );
                let _ = emitter.emit(
                    "icy-title",
                    IcyTitle {
                        url: station_url,
                        title,
                        relay_url,
                        connection_id,
                        position,
                    },
                );
            }
            relay::RelayEvent::Source {
                relay_url,
                station_url,
                connection_id,
                info,
            } => {
                let _ = emitter.emit(
                    "relay-source",
                    RelaySourceEvent {
                        relay_url,
                        station_url,
                        connection_id,
                        info,
                    },
                );
            }
        });
        #[cfg(target_os = "linux")]
        let started = relay_listener
            .map_err(|e| e.to_string())
            .and_then(|listener| relay::Relay::start_reserved(listener, on_event));
        #[cfg(not(target_os = "linux"))]
        let started = relay::Relay::start(on_event).await;
        match started {
            Ok(relay) => {
                *handle.state::<AppState>().relay.lock().unwrap() = Some(relay);
            }
            Err(e) => eprintln!("aerowave: no local relay ({e}) - playing streams direct"),
        }
    });
}

fn setup_app(
    app: &mut tauri::App,
    hls_state: Arc<hls::Hls>,
    #[cfg(target_os = "linux")] relay_listener: std::io::Result<std::net::TcpListener>,
) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle();
    let store = Store::load(handle);
    let portable = std::env::current_exe()
        .is_ok_and(|exe| aerowave_core::settings::settings_are_portable(store.path(), &exe));
    app.manage(AppState {
        emergency_tone: emergency_tone::EmergencyTone::new(),
        store,
        portable,
        window_actions: Mutex::new(WindowActionRequests::default()),
        sched: Mutex::new(scheduler::SchedState::default()),
        power_updates: Mutex::new(()),
        recent: Arc::new(RecentTracks::default()),
        scanner: source_scan::Scanner::new(),
        relay: Mutex::new(None),
        hls: hls_state,
    });
    spawn_relay(
        handle.clone(),
        #[cfg(target_os = "linux")]
        relay_listener,
    );
    #[cfg(desktop)]
    setup_desktop(app)?;
    Ok(())
}

#[cfg(desktop)]
fn setup_desktop(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle();
    #[cfg(desktop)]
    build_tray(handle)?;

    #[cfg(any(windows, target_os = "linux"))]
    if let Some(window) = app.get_webview_window("main") {
        let _ = watch_page_process(&window);
    }

    // A portable copy that has been moved, or reinstalled to a new
    // versioned directory, leaves a logon entry pointing at a path
    // that no longer exists. One registry read puts it right.
    #[cfg(windows)]
    {
        let want = handle
            .state::<AppState>()
            .store
            .data
            .lock()
            .unwrap()
            .settings
            .start_with_windows;
        if want && !logon::entry_is_this_exe() {
            let _ = logon::enable_for_this_exe();
        }
    }

    #[cfg(desktop)]
    {
        // hwnd() waits for the UI thread when called elsewhere. Capture
        // it here, on that thread, so a busy window cannot delay a
        // committed power action past an alarm. Hiding or minimizing
        // the main window keeps this handle until the app exits.
        #[cfg(windows)]
        let power_window = app
            .get_webview_window("main")
            .and_then(|window| window.hwnd().ok())
            .map(|window| window.0 as isize);
        #[cfg(not(windows))]
        let power_window = None;
        scheduler::spawn(handle.clone(), power_window);
    }

    // Launched by the autostart entry: go straight to the tray.
    #[cfg(desktop)]
    if std::env::args().any(|a| a == "--minimized") {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.hide();
            emit_render_visibility(handle);
        }
    }
    Ok(())
}

#[cfg(desktop)]
fn handle_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }
    match event {
        WindowEvent::Resized(_) | WindowEvent::Focused(_) => {
            // Focus changes cue a native visibility check.
            emit_render_visibility(window.app_handle());
        }
        WindowEvent::CloseRequested { api, .. } => {
            // Wait for pending settings writes before deciding whether to close.
            api.prevent_close();
            queue_window_action(window.app_handle(), WindowAction::Close);
        }
        _ => {}
    }
}

/// Release a close or quit whose page can no longer finish saving.
#[cfg(desktop)]
fn main_page_lost(app: &AppHandle) {
    // The first page can start loading before setup has managed the state.
    if let Some(state) = app.try_state::<AppState>() {
        state.window_actions.lock().unwrap().page_lost();
    }
}

#[cfg(desktop)]
fn handle_page_load(webview: &tauri::Webview, payload: &PageLoadPayload<'_>) {
    // `Started` means a new document has already replaced the old page.
    if webview.label() == "main" && payload.event() == PageLoadEvent::Started {
        main_page_lost(webview.app_handle());
    }
}

/// A crashed page may never load another document, so watch its process too.
/// Tauri reloads a crashed page on macOS, where `handle_page_load` is enough.
#[cfg(windows)]
fn watch_page_process(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
    };

    let app = window.app_handle().clone();
    window.with_webview(move |webview| {
        let handler =
            webview2_com::ProcessFailedEventHandler::create(Box::new(move |_, failure| {
                let Some(failure) = failure else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                // SAFETY: WebView2 keeps the event arguments alive for this call,
                // and `kind` is a live local for it to write to.
                unsafe { failure.ProcessFailedKind(&raw mut kind)? };
                // The page survives a frame, GPU or utility failure, and an
                // unresponsive page may only be busy saving.
                if matches!(
                    kind,
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                        | COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                ) {
                    main_page_lost(&app);
                }
                Ok(())
            }));
        let mut token = 0;
        // SAFETY: Tauri runs this on the UI thread that owns the live controller.
        // WebView2 keeps its own reference to the handler.
        let watching = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.add_ProcessFailed(&handler, &raw mut token))
        };
        if let Err(error) = watching {
            eprintln!("aerowave: cannot watch for a crashed page: {error}");
        }
    })
}

/// See the Windows version. WebKitGTK reports only the page's own process here.
#[cfg(target_os = "linux")]
fn watch_page_process(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::WebViewExt;

    let app = window.app_handle().clone();
    window.with_webview(move |webview| {
        webview
            .inner()
            .connect_web_process_terminated(move |_, _| main_page_lost(&app));
    })
}

fn platform_builder() -> tauri::Builder<tauri::Wry> {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // A second launch just brings the running one forward.
            surface(app);
        }))
        .on_window_event(handle_window_event)
        .on_page_load(handle_page_load)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ));
    #[cfg(all(desktop, debug_assertions))]
    let builder = builder.plugin(
        tauri_plugin_mcp_bridge::Builder::new()
            .bind_address("127.0.0.1")
            .build(),
    );
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_android_audio::init());
    builder
}

/// Configure platform services and run Aerowave.
///
/// # Panics
///
/// Panics if Tauri cannot start or run the application or the bundled tray
/// icon is missing.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let hls_state: Arc<hls::Hls> = Arc::new(hls::Hls::default());
    let hls_protocol = hls_state.clone();
    configure_portable_webview();
    let context = tauri::generate_context!();
    // WebKit must decode a session image before MPRIS advertises its URL.
    // Grant only this listener's origin to images before the window is built.
    #[cfg(target_os = "linux")]
    let (context, relay_listener) = {
        let mut context = context;
        let listener = relay::Relay::reserve_listener();
        if let Some(address) = listener
            .as_ref()
            .ok()
            .and_then(|socket| socket.local_addr().ok())
        {
            allow_relay_artwork(&mut context, address.port());
        }
        (context, listener)
    };

    platform_builder()
        .register_asynchronous_uri_scheme_protocol("awhls", {
            let hls = hls_protocol.clone();
            move |_ctx, request, responder| {
                let hls = hls.clone();
                tauri::async_runtime::spawn(async move {
                    responder.respond(hls_response(&hls, request).await);
                });
            }
        })
        .setup(move |app| {
            setup_app(
                app,
                hls_state,
                #[cfg(target_os = "linux")]
                relay_listener,
            )
        })
        .invoke_handler(tauri::generate_handler![
            create_backup,
            inspect_backup,
            read_backup_file,
            read_recovery_backup,
            save_backup_file,
            restore_backup,
            get_state,
            local_time,
            save_stations,
            save_alarms,
            alarm_occurrences,
            skip_alarm,
            save_settings,
            pick_folder,
            folder_info,
            random_track,
            preview_track,
            backup_track,
            probe_stream,
            relay_url,
            relay_close,
            media_artwork_url,
            local_file_url,
            track_artwork,
            hls_session,
            hls_close,
            browse_stations,
            station_logo,
            cancel_station_thumbnail,
            station_art,
            browse_countries,
            browse_tags,
            browse_facets,
            next_alarm,
            set_sleep_timer,
            cancel_sleep_timer,
            get_sleep_timer,
            power_status,
            test_alarm,
            dismiss_test_alarm,
            snooze_alarm,
            dismiss_alarm,
            start_emergency_tone,
            set_emergency_tone_volume,
            fade_emergency_tone,
            window_render_visible,
            hide_window,
            quit_app,
            request_window_action,
            acknowledge_window_action,
            complete_window_action,
            config_location,
            get_storage_status,
            retry_settings_storage,
            pending_alarm,
        ])
        .run(context)
        .expect("error while running Aerowave");
}
