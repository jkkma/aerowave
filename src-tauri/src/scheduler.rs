//! The alarm clock itself.
//!
//! Scheduling deliberately lives in Rust rather than in a `setInterval` in
//! the webview: `WebView2` throttles timers in hidden or occluded windows, and
//! an alarm that only fires when you are already looking at the window is no
//! alarm at all. The webview is told *when* to ring and *what* to play; it
//! plays the selected media, with a separate native emergency tone as fallback.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use aerowave_core::ring::{deadline_remaining_ms, RingAction, RingActions, RingHolds};
use aerowave_core::schedule;
use aerowave_core::sleep::{
    power_clock_interrupted, wake_plan, AlarmWakeHold, SleepAction, SleepEffect, SleepOutcome,
    SleepSnapshot,
};
use aerowave_core::source_resolution::{
    accepts_result, cancel_unresolved_ring, Decision, Resolution,
};
#[cfg(desktop)]
use chrono::DateTime;
use chrono::Local;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

use crate::power;
use crate::source_scan::Pick;
use crate::store::{Alarm, AlarmSource};
use crate::AppState;

#[cfg(desktop)]
mod occurrence;

#[derive(Default)]
pub struct SchedState {
    /// alarm id -> last claimed "%Y-%m-%d %H:%M" occurrence or snooze minute.
    fired: HashMap<String, String>,
    fired_revisions: HashMap<String, String>,
    /// alarm id -> elapsed deadline and its wall-time display projection.
    snoozed: HashMap<String, schedule::Snooze>,
    /// Whatever is ringing right now.
    pub ringing: Option<String>,
    pub preview_alarm: Option<Alarm>,
    pub payload: Option<FirePayload>,
    pub(crate) ring_generation: u64,
    auto_stop_at_elapsed_ms: Option<u64>,
    /// The track each folder alarm's current occurrence is playing, held so
    /// that the snoozes after it come back with the same one.
    holds: RingHolds,
    actions: RingActions,
    last_tick: i64,
    pub sleep: SleepSnapshot,
    thread: Option<std::thread::Thread>,
    wake_at_ms: Option<i64>,
    wake_error: Option<String>,
    wake_hold: AlarmWakeHold,
    reported_alarm_awake: bool,
    power_committed: bool,
}

/// Windows uptime includes time asleep and cannot jump when its wall clock is
/// corrected. Calendar alarms still use Local; duration timers use this clock.
fn elapsed_ms() -> u64 {
    #[cfg(windows)]
    {
        // SAFETY: This call takes no arguments and reads the system uptime.
        unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() }
    }
    #[cfg(not(windows))]
    {
        static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        duration_ms(START.get_or_init(Instant::now).elapsed())
    }
}

fn duration_ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

pub fn sleep_snapshot(app: &AppHandle) -> SleepSnapshot {
    let state = app.state::<AppState>();
    let mut sched = state.sched.lock().unwrap();
    sched
        .sleep
        .sample(Local::now().timestamp_millis(), elapsed_ms());
    sched.sleep.clone()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerStatus {
    #[serde(flatten)]
    capabilities: power::PowerCapabilities,
    armed_at_ms: Option<i64>,
    staying_awake: bool,
    error: Option<String>,
}

pub fn power_status(app: &AppHandle) -> PowerStatus {
    let capabilities = power::capabilities();
    let state = app.state::<AppState>();
    let sched = state.sched.lock().unwrap();
    PowerStatus {
        capabilities,
        armed_at_ms: sched.wake_at_ms,
        staying_awake: sched.reported_alarm_awake,
        error: sched.wake_error.clone(),
    }
}

/// Changes to alarms, snoozes and settings should update Windows' timer
/// immediately, including when the next clock tick has not arrived yet.
pub fn refresh(app: &AppHandle) {
    if let Some(thread) = &app.state::<AppState>().sched.lock().unwrap().thread {
        thread.unpark();
    }
}

pub fn ensure_power_idle(app: &AppHandle) -> Result<(), String> {
    if app
        .state::<AppState>()
        .sched
        .lock()
        .unwrap()
        .power_committed
    {
        Err("Windows is already starting the power action".into())
    } else {
        Ok(())
    }
}

pub fn set_sleep_timer(
    app: &AppHandle,
    minutes: u32,
    action: SleepAction,
) -> Result<SleepSnapshot, String> {
    if minutes == 0 {
        return cancel_sleep_timer(app);
    }
    if action != SleepAction::Stop {
        let caps = power::capabilities();
        if (action == SleepAction::Sleep && !caps.sleep_supported)
            || (action == SleepAction::Shutdown && !caps.shutdown_supported)
        {
            return Err(caps.message);
        }
    }
    let snapshot = {
        let state = app.state::<AppState>();
        let mut sched = state.sched.lock().unwrap();
        if sched.power_committed {
            return Err("Windows is already starting the power action".into());
        }
        if sched.ringing.is_some() {
            return Err("Dismiss or snooze the alarm before setting a sleep timer".into());
        }
        sched.sleep.start_monotonic(
            Local::now().timestamp_millis(),
            elapsed_ms(),
            minutes,
            action,
        )?;
        sched.sleep.clone()
    };
    let _ = app.emit("sleep-timer-updated", &snapshot);
    refresh(app);
    Ok(snapshot)
}

pub fn cancel_sleep_timer(app: &AppHandle) -> Result<SleepSnapshot, String> {
    let snapshot = {
        let state = app.state::<AppState>();
        let mut sched = state.sched.lock().unwrap();
        if sched.power_committed {
            return Err("Windows is already starting the power action".into());
        }
        sched.sleep.cancel(SleepOutcome::Cancelled);
        sched.sleep.clone()
    };
    let _ = app.emit("sleep-timer-updated", &snapshot);
    refresh(app);
    Ok(snapshot)
}

pub async fn test_alarm(app: &AppHandle, alarm: Alarm) -> Result<FirePayload, String> {
    let (snapshot, generation) = {
        let state = app.state::<AppState>();
        // Restore holds this gate through persistence; a test ring must not
        // appear after its idle check and then be silently cancelled.
        let _power_update = state.power_updates.lock().unwrap();
        let mut sched = state.sched.lock().unwrap();
        if sched.power_committed {
            return Err("Windows is already starting the power action".into());
        }
        if sched.ringing.is_some() {
            return Err("Dismiss the ringing alarm before testing another one".into());
        }
        sched.ringing = Some(alarm.id.clone());
        sched.preview_alarm = Some(alarm.clone());
        sched.payload = None;
        sched.ring_generation = sched.ring_generation.wrapping_add(1);
        sched.auto_stop_at_elapsed_ms = None;
        sched.sleep.cancel(SleepOutcome::Alarm);
        (sched.sleep.clone(), sched.ring_generation)
    };
    let _ = app.emit("sleep-timer-updated", snapshot);
    refresh(app);
    match begin_source(app, &alarm, "test", generation) {
        SourceResolution::Ready(payload) => {
            let state = app.state::<AppState>();
            let mut sched = state.sched.lock().unwrap();
            if !accepts_result(
                sched.ringing.as_deref(),
                &alarm.id,
                sched.ring_generation,
                generation,
            ) {
                return Err("alarm test was dismissed".into());
            }
            let payload = sched.publish_payload(payload);
            let _ = app.emit("alarm-fire", payload.clone());
            Ok(payload)
        }
        SourceResolution::Pending(mut pending) => loop {
            if let Some(payload) = pending.poll(app) {
                let state = app.state::<AppState>();
                let sched = state.sched.lock().unwrap();
                if !accepts_result(
                    sched.ringing.as_deref(),
                    &alarm.id,
                    sched.ring_generation,
                    generation,
                ) {
                    return Err("alarm test was dismissed".into());
                }
                let _ = app.emit("alarm-fire", payload.clone());
                return Ok(payload);
            }
            let active = {
                let state = app.state::<AppState>();
                let sched = state.sched.lock().unwrap();
                accepts_result(
                    sched.ringing.as_deref(),
                    &alarm.id,
                    sched.ring_generation,
                    generation,
                )
            };
            if !active {
                return Err("alarm test was dismissed".into());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        },
    }
}

impl SchedState {
    pub fn ensure_restore_idle(&self) -> Result<(), String> {
        if self.power_committed {
            return Err("Wait for the power action to finish before restoring a backup".into());
        }
        if self.ringing.is_some() || !self.snoozed.is_empty() {
            return Err("Dismiss the ringing or snoozed alarm before restoring a backup".into());
        }
        Ok(())
    }
    pub fn fired_at_key(&self, alarm_id: &str, key: &str) -> bool {
        self.fired.get(alarm_id).is_some_and(|fired| fired == key)
    }

    fn fired_key_for(&self, alarm: &Alarm) -> Option<&str> {
        aerowave_core::one_shot::same_scheduled_arm(
            alarm.days.is_empty(),
            &alarm.arming_revision,
            self.fired_revisions.get(&alarm.id).map(String::as_str),
        )
        .then(|| self.fired.get(&alarm.id).map(String::as_str))
        .flatten()
    }

    pub fn set_wake_enabled(&mut self, enabled: bool) {
        self.wake_hold.set_enabled(enabled);
    }

    fn start_ring_deadline(&mut self, minutes: u32) {
        self.auto_stop_at_elapsed_ms =
            (minutes > 0).then(|| elapsed_ms().saturating_add(u64::from(minutes) * 60_000));
    }

    fn with_remaining_stop(&self, mut payload: FirePayload) -> FirePayload {
        payload.auto_stop_remaining_ms = self
            .auto_stop_at_elapsed_ms
            .map(|deadline| deadline_remaining_ms(deadline, elapsed_ms()));
        payload
    }

    fn publish_payload(&mut self, payload: FirePayload) -> FirePayload {
        // The ring reaches the page when its source is ready, not when the
        // scheduler first claims it before a possible five-second scan.
        if self.payload.is_none() {
            self.start_ring_deadline(payload.auto_stop_mins);
        }
        let payload = self.with_remaining_stop(payload);
        self.payload = Some(payload.clone());
        payload
    }

    pub fn pending_payload(&self) -> Option<FirePayload> {
        self.payload
            .clone()
            .map(|payload| self.with_remaining_stop(payload))
    }

    fn active_alarm_cycle(&self) -> bool {
        (self.ringing.is_some() && self.preview_alarm.is_none()) || !self.snoozed.is_empty()
    }

    pub fn cancel_pending(&mut self, alarm_id: &str) {
        self.snoozed.remove(alarm_id);
        self.holds.release(alarm_id);
        // A delivered ring remains controllable after its definition changes.
        // A pending snooze or unresolved source, however, must not be revived.
        if self.ringing.as_deref() != Some(alarm_id) || self.payload.is_none() {
            self.actions.cancel(alarm_id);
        }
        if cancel_unresolved_ring(
            self.ringing.as_deref(),
            alarm_id,
            self.preview_alarm.is_some(),
            self.payload.is_some(),
        ) {
            self.ringing = None;
            self.preview_alarm = None;
            self.payload = None;
            self.ring_generation = self.ring_generation.wrapping_add(1);
            self.auto_stop_at_elapsed_ms = None;
        }
        if !self.active_alarm_cycle() {
            self.wake_hold = AlarmWakeHold::default();
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FirePayload {
    pub occurrence_id: String,
    pub alarm_id: String,
    pub label: String,
    pub hour: u32,
    pub minute: u32,
    /// "scheduled", "snooze", "catchup" or "test".
    pub trigger: String,
    /// "station", "folder", "none", or the native emergency fallback "tone".
    pub kind: String,
    /// Stream URL, for `kind == "station"`.
    pub url: Option<String>,
    pub station_id: Option<String>,
    pub logo: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub artwork_urls: Vec<String>,
    /// Absolute file path, for `kind == "folder"`.
    pub path: Option<String>,
    /// The folder that path came from, when it is the alarm's own. Lets the
    /// webview keep pulling tracks from it without looking the alarm up in
    /// stored state - which a test ring, deliberately unsaved, is not in.
    pub folder: Option<String>,
    /// Station name or track file name, for the display.
    pub title: Option<String>,
    pub volume: f64,
    pub fade_secs: u32,
    pub snooze_mins: u32,
    pub auto_stop_mins: u32,
    pub auto_stop_remaining_ms: Option<i64>,
    pub auto_snoozes: u32,
    pub auto_snoozed: u32,
    /// Set when the intended source was unusable and the tone stood in.
    pub note: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NextAlarm {
    pub alarm_id: String,
    pub label: String,
    pub at_ms: i64,
    pub in_secs: i64,
    pub snoozed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlarmOccurrence {
    pub alarm_id: String,
    pub next_at_ms: Option<i64>,
    pub skipped_at_ms: Option<i64>,
}

/// What a track shows under: its file name, with the extension trimmed off
/// later by the webview.
fn track_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || "track".into(),
        |name| name.to_string_lossy().into_owned(),
    )
}

impl FirePayload {
    fn new(alarm: &Alarm, trigger: &str, occurrence_id: u64) -> Self {
        Self {
            occurrence_id: occurrence_id.to_string(),
            alarm_id: alarm.id.clone(),
            label: alarm.label.clone(),
            hour: alarm.hour,
            minute: alarm.minute,
            trigger: trigger.into(),
            kind: "none".into(),
            url: None,
            station_id: None,
            logo: None,
            artwork_urls: Vec::new(),
            path: None,
            folder: None,
            title: None,
            volume: alarm.volume,
            fade_secs: alarm.fade_secs,
            snooze_mins: alarm.snooze_mins,
            auto_stop_mins: alarm.auto_stop_mins,
            auto_stop_remaining_ms: None,
            auto_snoozes: alarm.auto_snoozes,
            auto_snoozed: 0,
            note: None,
        }
    }
}

enum SourceResolution {
    Ready(FirePayload),
    Pending(PendingSource),
}

type PendingFolder = oneshot::Receiver<Result<Option<Pick>, String>>;

struct FolderCompletion {
    pick: Option<Pick>,
    elapsed_ms: u64,
}

struct PendingSource {
    generation: u64,
    payload: FirePayload,
    preferred_folder: Option<String>,
    preferred: Option<PendingFolder>,
    backup: Option<PendingFolder>,
    gate: Box<Resolution<Pick>>,
    started: Instant,
}

fn begin_source(
    app: &AppHandle,
    alarm: &Alarm,
    trigger: &str,
    generation: u64,
) -> SourceResolution {
    let state = app.state::<AppState>();
    let (station, backup_folder) = {
        let data = state.store.data.lock().unwrap();
        let station = match &alarm.source {
            AlarmSource::Station { station_id } => {
                data.stations.iter().find(|s| &s.id == station_id).cloned()
            }
            AlarmSource::Folder { .. } => None,
        };
        (station, data.settings.backup_folder.clone())
    };
    let mut payload = FirePayload::new(alarm, trigger, generation);
    payload.auto_snoozed = state
        .sched
        .lock()
        .unwrap()
        .actions
        .used(&alarm.id, generation);
    if let Some(station) = station {
        payload.kind = "station".into();
        payload.url = Some(station.url);
        payload.station_id = Some(station.id);
        payload.logo = Some(station.logo);
        payload.artwork_urls = station.artwork_urls;
        payload.title = Some(station.name);
        return SourceResolution::Ready(payload);
    }
    let preferred_folder = match &alarm.source {
        AlarmSource::Folder { path } => Some(path.clone()),
        AlarmSource::Station { .. } => None,
    };
    let mut gate = Box::new(Resolution::new(0));
    // Submit backup first. It has its own worker, so a stalled preferred share
    // cannot prevent a responsive local backup from returning.
    let backup = backup_folder.as_ref().and_then(|folder| {
        let app = app.clone();
        state
            .scanner
            .pick(
                PathBuf::from(folder),
                None,
                state.recent.clone(),
                true,
                move |path| {
                    app.asset_protocol_scope()
                        .allow_file(path)
                        .map_err(|e| e.to_string())
                },
            )
            .ok()
    });
    if backup.is_none() {
        gate.backup(None, 0);
    }
    let held = preferred_folder.as_deref().and_then(|folder| {
        state
            .sched
            .lock()
            .unwrap()
            .holds
            .held_for(&alarm.id, trigger, folder)
            .map(PathBuf::from)
    });
    let preferred = preferred_folder.as_ref().and_then(|folder| {
        let app = app.clone();
        state
            .scanner
            .pick(
                PathBuf::from(folder),
                held,
                state.recent.clone(),
                false,
                move |path| {
                    app.asset_protocol_scope()
                        .allow_file(path)
                        .map_err(|e| e.to_string())
                },
            )
            .ok()
    });
    if preferred.is_none() {
        gate.preferred(None, 0);
    }
    SourceResolution::Pending(PendingSource {
        generation,
        payload,
        preferred_folder,
        preferred,
        backup,
        gate,
        started: Instant::now(),
    })
}

fn poll_folder(receiver: &mut Option<PendingFolder>, started: Instant) -> Option<FolderCompletion> {
    let pick = match receiver.as_mut()?.try_recv() {
        Ok(result) => result.ok().flatten(),
        Err(oneshot::error::TryRecvError::Closed) => None,
        Err(oneshot::error::TryRecvError::Empty) => return None,
    };
    *receiver = None;
    let completed_at = pick
        .as_ref()
        .map_or_else(Instant::now, |track| track.completed_at);
    Some(FolderCompletion {
        pick,
        elapsed_ms: duration_ms(completed_at.saturating_duration_since(started)),
    })
}

impl PendingSource {
    fn poll(&mut self, app: &AppHandle) -> Option<FirePayload> {
        if let Some(completion) = poll_folder(&mut self.preferred, self.started) {
            self.gate.preferred(completion.pick, completion.elapsed_ms);
        }
        if let Some(completion) = poll_folder(&mut self.backup, self.started) {
            self.gate.backup(completion.pick, completion.elapsed_ms);
        }
        let now = duration_ms(self.started.elapsed());
        let decision = self.gate.decide(now)?;
        let state = app.state::<AppState>();
        let mut payload = self.payload.clone();
        let mut sched = state.sched.lock().unwrap();
        if !accepts_result(
            sched.ringing.as_deref(),
            &payload.alarm_id,
            sched.ring_generation,
            self.generation,
        ) {
            return None;
        }
        // The snapshot claimed at fire time owns this occurrence. Ordinary
        // edits apply to later rings; disabling or deleting this alarm cancels
        // an unresolved ring by advancing its generation in cancel_pending.
        let (picked, own) = match decision {
            Decision::Preferred(picked) => (Some(picked), true),
            Decision::Backup(picked) => (Some(picked), false),
            Decision::Unavailable => (None, false),
        };
        if let Some(Pick {
            path: track, total, ..
        }) = picked
        {
            let path = track.to_string_lossy().to_string();
            state.recent.remember(&track, total);
            payload.kind = "folder".into();
            payload.title = Some(track_name(&track));
            if own {
                if let Some(folder) = self
                    .preferred_folder
                    .as_deref()
                    .filter(|_| payload.trigger != "test")
                {
                    sched.holds.remember(&payload.alarm_id, folder, &path);
                }
                payload.folder = self.preferred_folder.take();
            } else {
                payload.note = Some(
                    "alarm source unavailable - playing from the backup folder instead".into(),
                );
            }
            payload.path = Some(path);
        }
        if payload.kind == "none" {
            payload.note = Some(if now >= 5_000 {
                "alarm source did not respond within five seconds, and no backup track was available"
            } else {
                "no playable alarm source or backup track was available"
            }.into());
        }
        Some(sched.publish_payload(payload))
    }
}

/// Bring the window back from wherever it went and put it in front.
fn surface_window(app: &AppHandle) {
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_always_on_top(true);
        let _ = w.set_focus();
        crate::emit_render_visibility(app);
    }
}

#[cfg(desktop)]
fn fire(
    app: &AppHandle,
    alarm: &Alarm,
    trigger: &str,
    observed_at: &DateTime<Local>,
    pending: &mut Option<PendingSource>,
) -> bool {
    let state = app.state::<AppState>();
    let (sleep, generation, claimed_alarm) = {
        // A skip save holds this gate through persistence. Its success cannot
        // overtake a claim of the skipped occurrence.
        let _power_update = state.power_updates.lock().unwrap();
        // Claim the occurrence and its bounded snooze hold before any
        // filesystem request.
        let data = state.store.data.lock().unwrap();
        let mut sched = state.sched.lock().unwrap();
        let wake_enabled = cfg!(windows) && data.settings.wake_for_alarms;
        let Some(current) = data.alarms.iter().find(|a| a.id == alarm.id) else {
            return false;
        };
        if current != alarm {
            return false;
        }
        let is_snooze = trigger == "snooze";
        if !is_snooze && !state.store.scheduled_enabled(current) {
            return false;
        }
        let now = Local::now();
        // A save may outlast a wall-clock correction. Keep catch-up scanning
        // from the earlier sample if the clock moved back while we waited.
        sched.last_tick = sched.last_tick.min(now.timestamp());
        if !schedule::alarm_may_fire_elapsed(
            is_snooze,
            current.enabled,
            sched.snoozed.get(&alarm.id).copied(),
            now.timestamp(),
            elapsed_ms(),
            sched.ringing.is_some(),
        ) {
            return false;
        }
        let key = if is_snooze {
            now.format("%Y-%m-%d %H:%M").to_string()
        } else {
            let Some(key) = occurrence::scheduled_claim_key(
                schedule::Recurrence {
                    hour: current.hour,
                    minute: current.minute,
                    days: &current.days,
                },
                current.skip_date.as_deref(),
                observed_at,
                &now,
                sched.fired_key_for(current),
            ) else {
                return false;
            };
            key
        };
        sched.ringing = Some(alarm.id.clone());
        sched.preview_alarm = None;
        sched.payload = None;
        sched.ring_generation = sched.ring_generation.wrapping_add(1);
        sched.auto_stop_at_elapsed_ms = None;
        let generation = sched.ring_generation;
        sched
            .actions
            .begin(&alarm.id, generation, is_snooze, alarm.auto_snoozes);
        if !is_snooze {
            sched.holds.release(&alarm.id);
        }
        sched.snoozed.remove(&alarm.id);
        sched.fired.insert(alarm.id.clone(), key);
        sched
            .fired_revisions
            .insert(alarm.id.clone(), alarm.arming_revision.clone());
        if !is_snooze && current.days.is_empty() {
            // This memory-only claim remains effective across days even when
            // both durable writes fail. Snoozes belong to the same occurrence
            // and deliberately bypass the scheduled-arm receipt.
            state.store.claim_one_shot(current);
        }
        let claimed_alarm = current.clone();
        sched.wake_hold.alarm_fired(wake_enabled);
        sched.sleep.cancel(SleepOutcome::Alarm);
        (sched.sleep.clone(), sched.ring_generation, claimed_alarm)
    };
    let _ = app.emit("sleep-timer-updated", sleep);
    match begin_source(app, &claimed_alarm, trigger, generation) {
        SourceResolution::Ready(payload) => {
            let mut sched = state.sched.lock().unwrap();
            if accepts_result(
                sched.ringing.as_deref(),
                &alarm.id,
                sched.ring_generation,
                generation,
            ) {
                let payload = sched.publish_payload(payload);
                surface_window(app);
                let _ = app.emit("alarm-fire", payload);
            }
        }
        SourceResolution::Pending(work) => *pending = Some(work),
    }

    let _ = app.emit("alarms-updated", ());
    let _ = app.emit("storage-status-updated", ());
    true
}

/// A preview shares the display with real alarms but must not dismiss their
/// occurrences or discard a saved snooze, even when it uses the same alarm id.
pub fn dismiss_test(app: &AppHandle, alarm_id: &str, occurrence: u64) -> Result<(), String> {
    let state = app.state::<AppState>();
    {
        let mut sched = state.sched.lock().unwrap();
        if sched.preview_alarm.as_ref().map(|a| a.id.as_str()) != Some(alarm_id)
            || sched.ring_generation != occurrence
        {
            return Err("That alarm test is no longer active".into());
        }
        state.emergency_tone.stop(sched.ring_generation);
        sched.preview_alarm = None;
        sched.payload = None;
        sched.ring_generation = sched.ring_generation.wrapping_add(1);
        sched.auto_stop_at_elapsed_ms = None;
        if sched.ringing.as_deref() == Some(alarm_id) {
            sched.ringing = None;
        }
        // Keep the decision and the window change together so a newly claimed
        // real ring cannot lose its always-on-top grab to this old preview.
        if sched.ringing.is_none() {
            #[cfg(desktop)]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_always_on_top(false);
            }
        }
    }
    refresh(app);
    Ok(())
}

/// Stop the ringing: drop the always-on-top grab and clear the snooze.
pub fn dismiss(
    app: &AppHandle,
    alarm_id: &str,
    occurrence: u64,
    automatic: bool,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut sched = state.sched.lock().unwrap();
    if sched
        .preview_alarm
        .as_ref()
        .is_some_and(|alarm| alarm.id == alarm_id)
    {
        return Err("A test alarm uses its own dismissal".into());
    }
    let changed = sched
        .actions
        .complete(alarm_id, occurrence, RingAction::Dismiss, automatic)?;
    // Keep the held song briefly available for a manual Snooze that overtook
    // automatic dismissal. Fresh occurrences always draw their own song.
    if !automatic {
        sched.holds.release(alarm_id);
    }
    if !changed {
        return Ok(());
    }
    sched.snoozed.remove(alarm_id);
    if sched.ringing.as_deref() == Some(alarm_id) {
        state.emergency_tone.stop(sched.ring_generation);
        sched.ringing = None;
        sched.preview_alarm = None;
        sched.payload = None;
        sched.ring_generation = sched.ring_generation.wrapping_add(1);
        sched.auto_stop_at_elapsed_ms = None;
    }
    if sched.ringing.is_none() {
        if sched.snoozed.is_empty() {
            sched.wake_hold = AlarmWakeHold::default();
        }
        #[cfg(desktop)]
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_always_on_top(false);
        }
    }
    drop(sched);
    refresh(app);
    let _ = app.emit("alarms-updated", ());
    Ok(())
}

pub fn snooze(
    app: &AppHandle,
    alarm_id: &str,
    occurrence: u64,
    minutes: u32,
    automatic: bool,
) -> Result<i64, String> {
    let state = app.state::<AppState>();
    let at_ms = {
        let data = state.store.data.lock().unwrap();
        if !data.alarms.iter().any(|alarm| alarm.id == alarm_id) {
            return Err("that alarm is no longer saved".into());
        }
        let wake_enabled = cfg!(windows) && data.settings.wake_for_alarms;
        let mut sched = state.sched.lock().unwrap();
        if sched
            .preview_alarm
            .as_ref()
            .is_some_and(|a| a.id == alarm_id)
        {
            return Err("A test alarm cannot schedule a snooze".into());
        }
        if !sched
            .actions
            .complete(alarm_id, occurrence, RingAction::Snooze, automatic)?
        {
            return sched
                .snoozed
                .get(alarm_id)
                .map(|snooze| snooze.projected_at_ms(Local::now().timestamp_millis(), elapsed_ms()))
                .ok_or_else(|| "that alarm is no longer snoozed".into());
        }
        let duration = Duration::from_secs(u64::from(minutes.max(1)) * 60);
        let now_wall_ms = Local::now().timestamp_millis();
        let at_ms =
            now_wall_ms.saturating_add(i64::try_from(duration.as_millis()).unwrap_or(i64::MAX));
        // Windows uptime includes suspend. Other targets' monotonic clocks may
        // not, so keep their wall-clock catch-up behavior after sleep.
        #[cfg(windows)]
        let snooze = schedule::Snooze::with_elapsed_deadline(
            at_ms.div_euclid(1000),
            elapsed_ms().saturating_add(duration_ms(duration)),
        );
        #[cfg(not(windows))]
        let snooze = schedule::Snooze::new(at_ms.div_euclid(1000));
        sched.snoozed.insert(alarm_id.to_string(), snooze);
        // A manual snooze may overtake an automatic dismissal after the ring
        // and its old hold were cleared. This accepted action starts a new
        // active wait for the same occurrence.
        sched.wake_hold.alarm_fired(wake_enabled);
        if sched.ringing.as_deref() == Some(alarm_id) {
            state.emergency_tone.stop(sched.ring_generation);
            sched.ringing = None;
            sched.payload = None;
            sched.ring_generation = sched.ring_generation.wrapping_add(1);
            sched.auto_stop_at_elapsed_ms = None;
        }
        if sched.ringing.is_none() {
            #[cfg(desktop)]
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_always_on_top(false);
            }
        }
        at_ms
    };
    let _ = app.emit("alarms-updated", ());
    refresh(app);
    Ok(at_ms)
}

pub fn next_alarm(app: &AppHandle) -> Option<NextAlarm> {
    let state = app.state::<AppState>();
    let alarms = state.store.data.lock().unwrap().alarms.clone();
    let snoozed = state.sched.lock().unwrap().snoozed.clone();
    let now = Local::now();
    let now_wall_ms = now.timestamp_millis();
    let now_elapsed_ms = elapsed_ms();

    let mut best: Option<(i64, &Alarm, bool)> = None;
    for alarm in &alarms {
        let mut candidates: Vec<(i64, bool)> = Vec::new();
        if let Some(snooze) = snoozed.get(&alarm.id) {
            candidates.push((snooze.projected_at_ms(now_wall_ms, now_elapsed_ms), true));
        }
        if state.store.scheduled_enabled(alarm) {
            if let Some(at) = schedule::next_occurrence_except(
                alarm.hour,
                alarm.minute,
                &alarm.days,
                alarm.skip_date.as_deref(),
                &now,
            ) {
                candidates.push((at.saturating_mul(1000), false));
            }
        }
        for (at, is_snooze) in candidates {
            if best.is_none_or(|(b, _, _)| at < b) {
                best = Some((at, alarm, is_snooze));
            }
        }
    }

    best.map(|(at, alarm, is_snooze)| NextAlarm {
        alarm_id: alarm.id.clone(),
        label: alarm.label.clone(),
        at_ms: at,
        in_secs: at.saturating_sub(now_wall_ms) / 1000,
        snoozed: is_snooze,
    })
}

pub fn alarm_occurrences(app: &AppHandle) -> Vec<AlarmOccurrence> {
    let state = app.state::<AppState>();
    let alarms = state.store.data.lock().unwrap().alarms.clone();
    let now = Local::now();
    alarms
        .into_iter()
        .map(|alarm| {
            let next_at_ms = state
                .store
                .scheduled_enabled(&alarm)
                .then(|| {
                    schedule::next_occurrence_except(
                        alarm.hour,
                        alarm.minute,
                        &alarm.days,
                        alarm.skip_date.as_deref(),
                        &now,
                    )
                })
                .flatten()
                .and_then(|seconds| seconds.checked_mul(1000));
            let skipped_at_ms = alarm
                .enabled
                .then(|| {
                    schedule::future_skipped_occurrence(
                        alarm.hour,
                        alarm.minute,
                        &alarm.days,
                        alarm.skip_date.as_deref(),
                        &now,
                    )
                })
                .flatten()
                .and_then(|seconds| seconds.checked_mul(1000));
            AlarmOccurrence {
                alarm_id: alarm.id,
                next_at_ms,
                skipped_at_ms,
            }
        })
        .collect()
}

/// One pass of the clock. Split out from the thread so the logic stays
/// readable and the borrow of the store stays short.
#[cfg(desktop)]
fn tick(
    app: &AppHandle,
    power: &mut power::PowerManager,
    pending_source: &mut Option<PendingSource>,
) {
    let now = Local::now();
    let now_secs = now.timestamp();
    let key = now.format("%Y-%m-%d %H:%M").to_string();

    let state = app.state::<AppState>();
    let alarms: Vec<Alarm> = state.store.data.lock().unwrap().alarms.clone();

    // Is something already ringing? Firing a second alarm on top of it would
    // tear down the first mid-connect in the webview - and mark its minute
    // consumed, so nobody ever hears it.
    let busy = state.sched.lock().unwrap().ringing.is_some();
    let mut fired_this_pass = false;

    let (due_snooze, stale_snoozes, last_tick) = {
        let mut sched = state.sched.lock().unwrap();
        let last = sched.last_tick;
        sched.last_tick = now_secs;

        let (due, expired) =
            schedule::next_due_snooze_elapsed(&mut sched.snoozed, now_secs, elapsed_ms(), busy);
        for id in &expired {
            sched.holds.release(id);
            sched.actions.cancel(id);
        }
        (due, expired, last)
    };

    if !stale_snoozes.is_empty() {
        // Nothing rings, but the readout should stop advertising it.
        let _ = app.emit("alarms-updated", ());
    }

    if let Some(id) = due_snooze {
        if let Some(alarm) = alarms.iter().find(|a| a.id == id) {
            let _ = power.keep_awake(true, true);
            fired_this_pass = fire(app, alarm, "snooze", &now, pending_source);
        }
    }

    for alarm in &alarms {
        if !state.store.scheduled_enabled(alarm) {
            continue;
        }
        let already = {
            let sched = state.sched.lock().unwrap();
            sched.fired_key_for(alarm).map(str::to_string)
        };

        let on_time = schedule::due_now_except(
            alarm.hour,
            alarm.minute,
            &alarm.days,
            alarm.skip_date.as_deref(),
            &now,
        );
        // Did its moment pass while the machine was asleep?
        let missed = schedule::missed_while_asleep_except(
            alarm.hour,
            alarm.minute,
            &alarm.days,
            alarm.skip_date.as_deref(),
            &now,
            last_tick,
        );

        if !(on_time || missed) {
            continue;
        }
        if already.as_deref() == Some(key.as_str()) {
            continue;
        }
        // Deliberately before the `fired` stamp: leaving this minute unconsumed
        // is the point. Clear the current ring inside the same minute and this
        // alarm still gets its turn; otherwise it is dropped without being
        // stamped, and without a one-shot being disabled for a ring nobody
        // heard.
        if busy || fired_this_pass {
            continue;
        }
        let _ = power.keep_awake(true, true);
        fired_this_pass = fire(
            app,
            alarm,
            if on_time { "scheduled" } else { "catchup" },
            &now,
            pending_source,
        );
    }
}

fn poll_source(app: &AppHandle, pending: &mut Option<PendingSource>) {
    let Some(work) = pending.as_mut() else {
        return;
    };
    let active = {
        let state = app.state::<AppState>();
        let sched = state.sched.lock().unwrap();
        accepts_result(
            sched.ringing.as_deref(),
            &work.payload.alarm_id,
            sched.ring_generation,
            work.generation,
        )
    };
    if !active {
        *pending = None;
        return;
    }
    if let Some(payload) = work.poll(app) {
        let generation = work.generation;
        *pending = None;
        let state = app.state::<AppState>();
        let sched = state.sched.lock().unwrap();
        if accepts_result(
            sched.ringing.as_deref(),
            &payload.alarm_id,
            sched.ring_generation,
            generation,
        ) {
            surface_window(app);
            let _ = app.emit("alarm-fire", payload);
        }
    }
}

#[derive(Default)]
struct CompletionRetry {
    running: Arc<AtomicBool>,
    next_attempt_ms: u64,
}

fn retry_one_shots(app: &AppHandle, retry: &mut CompletionRetry) {
    let now = elapsed_ms();
    if now < retry.next_attempt_ms
        || retry.running.load(Ordering::Acquire)
        || !app.state::<AppState>().store.has_pending_completions()
    {
        return;
    }
    retry.next_attempt_ms = now.saturating_add(15_000);
    retry.running.store(true, Ordering::Release);
    let running = retry.running.clone();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = app.state::<AppState>().store.retry_completions() {
            eprintln!("aerowave: {error}");
        }
        running.store(false, Ordering::Release);
        let _ = app.emit("alarms-updated", ());
        let _ = app.emit("storage-status-updated", ());
        refresh(&app);
    });
}

/// Start the once-a-second clock. Runs for the life of the process.
#[cfg(desktop)]
pub fn spawn(app: AppHandle, power_window: Option<isize>) {
    std::thread::spawn(move || {
        let mut power = power::PowerManager::new();
        let mut pending_power = None;
        let mut pending_source = None;
        let mut completion_retry = CompletionRetry::default();
        let mut last_power_tick = elapsed_ms();
        {
            let state = app.state::<AppState>();
            let mut sched = state.sched.lock().unwrap();
            sched.last_tick = Local::now().timestamp();
            sched.thread = Some(std::thread::current());
        }
        loop {
            poll_power_action(&app, &mut pending_power);
            poll_source(&app, &mut pending_source);
            let power_tick = elapsed_ms();
            // Alarms get first refusal, including a timer expiring on the
            // very same tick. tick holds Windows awake before any due
            // alarm enters source resolution, which can involve folder I/O.
            update_power(&app, &mut power);
            tick(&app, &mut power, &mut pending_source);
            retry_one_shots(&app, &mut completion_retry);
            update_power(&app, &mut power);
            tick_sleep(
                &app,
                &mut power,
                last_power_tick,
                &mut pending_power,
                power_window,
            );
            last_power_tick = power_tick;
            std::thread::park_timeout(Duration::from_secs(1));
        }
    });
}

fn update_power(app: &AppHandle, power: &mut power::PowerManager) {
    let state = app.state::<AppState>();
    let enabled = state.store.data.lock().unwrap().settings.wake_for_alarms;
    let next = if enabled {
        next_alarm(app).map(|a| a.at_ms)
    } else {
        None
    };
    let (plan, sleep_active) = {
        let mut sched = state.sched.lock().unwrap();
        let ringing = sched.ringing.is_some();
        let snoozing = !sched.snoozed.is_empty();
        let plan = sched.wake_hold.plan(
            Local::now().timestamp_millis(),
            next,
            ringing,
            snoozing,
            enabled,
        );
        (plan, sched.sleep.timer.is_some())
    };
    let awake_result = power.keep_awake(plan.keep_awake || sleep_active, plan.keep_display_awake);
    let wake_result = power.sync_wake(plan.arm_at_ms);
    let wake_at_ms = wake_result.as_ref().ok().and(plan.arm_at_ms);
    let alarm_awake = cfg!(windows) && plan.keep_awake && awake_result.is_ok();
    let wake_error = match (awake_result.err(), wake_result.err()) {
        (Some(awake), Some(wake)) => Some(format!("{awake} {wake}")),
        (Some(error), None) | (None, Some(error)) => Some(error),
        (None, None) => None,
    };
    let changed = {
        let mut sched = state.sched.lock().unwrap();
        let changed = sched.wake_at_ms != wake_at_ms
            || sched.wake_error != wake_error
            || sched.reported_alarm_awake != alarm_awake;
        sched.wake_at_ms = wake_at_ms;
        sched.wake_error = wake_error;
        sched.reported_alarm_awake = alarm_awake;
        changed
    };
    // Saving only unparks this thread. Notify after the Windows calls finish
    // so a frontend query made before them cannot leave stale success visible.
    if changed {
        let _ = app.emit("power-status-updated", ());
    }
}

struct PendingPowerAction {
    task: power::PendingAction,
    action: SleepAction,
    revision: u64,
    wake_hold: AlarmWakeHold,
}

fn finish_power_action(
    app: &AppHandle,
    action: SleepAction,
    revision: u64,
    wake_hold: AlarmWakeHold,
    result: Result<(), String>,
) {
    let state = app.state::<AppState>();
    let wake_enabled = cfg!(windows) && state.store.data.lock().unwrap().settings.wake_for_alarms;
    let failed = {
        let mut sched = state.sched.lock().unwrap();
        sched.power_committed = false;
        let active_cycle = sched.active_alarm_cycle();
        sched.wake_hold.finish_power_action(
            wake_hold,
            action,
            result.is_ok(),
            active_cycle,
            wake_enabled,
        );
        result
            .err()
            .filter(|error| sched.sleep.fail(revision, error.clone()))
            .map(|_| sched.sleep.clone())
    };
    if let Some(failed) = failed {
        let _ = app.emit("sleep-timer-updated", failed);
    }
}

fn poll_power_action(app: &AppHandle, pending: &mut Option<PendingPowerAction>) {
    let Some(result) = pending.as_ref().and_then(|p| p.task.try_result()) else {
        return;
    };
    let completed = pending.take().unwrap();
    finish_power_action(
        app,
        completed.action,
        completed.revision,
        completed.wake_hold,
        result,
    );
}

/// Atomically recheck alarm priority and consume the pending power action.
fn claim_power_action(
    app: &AppHandle,
    power: &mut power::PowerManager,
    last_tick: u64,
    action: SleepAction,
    revision: u64,
) -> Option<(SleepSnapshot, AlarmWakeHold)> {
    let state = app.state::<AppState>();
    // Alarm/settings writers use this gate too. Refresh Windows from
    // their latest saved state before committing suspension, then
    // refuse later writes until the OS call has returned.
    let _power_update = state.power_updates.try_lock().ok()?;
    update_power(app, power);
    let next = next_alarm(app).map(|a| a.at_ms);
    let data = state.store.data.lock().unwrap();
    let mut sched = state.sched.lock().unwrap();
    if sched.sleep.revision != revision {
        return None;
    }
    let now = Local::now();
    let now_ms = now.timestamp_millis();
    let due = data.alarms.iter().any(|alarm| {
        state.store.scheduled_enabled(alarm)
            && schedule::unclaimed_due_alarm_except(
                alarm.hour,
                alarm.minute,
                &alarm.days,
                alarm.skip_date.as_deref(),
                &now,
                sched.last_tick,
                sched.fired_key_for(alarm),
            )
    });
    let alarm_priority = due || wake_plan(now_ms, next, sched.ringing.is_some()).keep_awake;
    // Preparation can cross the dispatch deadline too. Recheck all
    // cancellation rules with a fresh elapsed sample at the boundary.
    let elapsed = elapsed_ms();
    let dispatch = sched.sleep.advance_monotonic(
        now_ms,
        elapsed,
        false,
        alarm_priority,
        power_clock_interrupted(last_tick, elapsed),
    );
    if dispatch != SleepEffect::Execute(action) {
        let cancelled = sched.sleep.clone();
        drop(sched);
        let _ = app.emit("sleep-timer-updated", cancelled);
        return None;
    }
    if !sched.sleep.commit_power(revision) {
        return None;
    }
    // This lock is the cancellation boundary. Commands arriving
    // afterwards report that Windows is starting the action, rather
    // than reporting success for a cancellation they cannot honor.
    sched.power_committed = true;
    // S0 display-off must see the old snooze request released. A
    // successful Sleep keeps it suppressed until a fresh ring claims
    // the cycle; a failed action can restore it while still active.
    let wake_hold = std::mem::take(&mut sched.wake_hold);
    Some((sched.sleep.clone(), wake_hold))
}

fn tick_sleep(
    app: &AppHandle,
    power: &mut power::PowerManager,
    last_tick: u64,
    pending_power: &mut Option<PendingPowerAction>,
    power_window: Option<isize>,
) {
    let now_ms = Local::now().timestamp_millis();
    let next = next_alarm(app).map(|a| a.at_ms);
    let state = app.state::<AppState>();
    let (effect, snapshot) = {
        let mut sched = state.sched.lock().unwrap();
        let ringing = sched.ringing.is_some();
        let imminent = wake_plan(now_ms, next, false).keep_awake;
        let elapsed = elapsed_ms();
        let resumed = power_clock_interrupted(last_tick, elapsed);
        let effect = sched
            .sleep
            .advance_monotonic(now_ms, elapsed, ringing, imminent, resumed);
        (effect, sched.sleep.clone())
    };
    if effect == SleepEffect::None {
        if snapshot.timer.is_some() {
            let _ = app.emit("sleep-timer-updated", &snapshot);
        }
        return;
    }
    if effect == SleepEffect::Countdown {
        // Do not take the alarm's always-on-top grab for a timer prompt.
        #[cfg(desktop)]
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
            crate::emit_render_visibility(app);
        }
    }
    if let SleepEffect::Execute(action) = effect {
        if action == SleepAction::Stop {
            let _ = app.emit("sleep-timer-updated", &snapshot);
            return;
        }
        let Some((committed, wake_hold)) =
            claim_power_action(app, power, last_tick, action, snapshot.revision)
        else {
            return;
        };
        let _ = app.emit("sleep-timer-updated", &committed);
        // Windows power calls must not occupy the clock thread. An automatic wake
        // needs this thread to restore power requests and fire the alarm even
        // while the Windows call is still pending on the worker.
        // Modern Standby starts through display power-off, so a leftover
        // system request could leave only the screen asleep. Keep a failed
        // release visible instead of claiming sleep.
        if let Err(error) = power.keep_awake(false, false) {
            finish_power_action(app, action, committed.revision, wake_hold, Err(error));
            return;
        }
        let status_changed = {
            let mut sched = state.sched.lock().unwrap();
            std::mem::take(&mut sched.reported_alarm_awake)
        };
        if status_changed {
            let _ = app.emit("power-status-updated", ());
        }
        match power::PendingAction::spawn(action, move |action| {
            power::execute(action, power_window)
        }) {
            Ok(task) => {
                *pending_power = Some(PendingPowerAction {
                    task,
                    action,
                    revision: committed.revision,
                    wake_hold,
                });
            }
            Err(error) => {
                finish_power_action(app, action, committed.revision, wake_hold, Err(error));
            }
        }
    } else {
        let _ = app.emit("sleep-timer-updated", &snapshot);
    }
}
