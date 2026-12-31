/* =====================================================================
   AEROWAVE — front end.

   The webview owns the face and desktop playback; Android hands playback to
   its native media service so radio can continue in the background. Neither
   owns the clock: desktop alarms run in Rust and Android alarms run in its
   native service, because a throttled hidden webview cannot keep time.
   ===================================================================== */

const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const tauriMetadata = window.__TAURI_INTERNALS__?.metadata || {};
const IS_ANDROID = /Android/i.test(navigator.userAgent || "") ||
  /android/i.test(String(tauriMetadata.currentPlatform || tauriMetadata.platform || ""));
const IS_WINDOWS_DESKTOP = !IS_ANDROID && (
  /^(?:win32|win64|windows)$/i.test(String(tauriMetadata.currentPlatform || tauriMetadata.platform || "")) ||
  /^win/i.test(navigator.platform || "") || /\bWindows\b/i.test(navigator.userAgent || "")
);
const appWindow = IS_ANDROID ? null : window.__TAURI__.window?.getCurrentWindow?.();

// WebKitGTK repaints large filtered layers and a changing WebGL canvas on the
// CPU on this path. The class lets CSS use a precomposed backdrop there while
// Windows keeps the original layered animation.
const IS_LINUX_WEBVIEW = !IS_ANDROID && /\bLinux\b/i.test(
  `${navigator.platform || ""} ${navigator.userAgent || ""}`
);
document.body.classList.toggle("linux", IS_LINUX_WEBVIEW);
document.body.classList.toggle("android", IS_ANDROID);

// A tray-hidden WebView can still report a visible document. Only the visual
// effects follow the native window; playback and alarm timers keep running.
let nativeRenderVisible = !appWindow;
let renderVisibilityRevision = 0;
let renderVisible = null;
let onArtworkVisibilityChange = null;
window.aerowaveVisuals = { visible: () => renderVisible };

function syncVisualVisibility() {
  const visible = nativeRenderVisible && !document.hidden;
  if (visible === renderVisible) return;
  renderVisible = visible;
  document.body.classList.toggle("visuals-paused", !visible);
  window.aerowaveOrb?.syncVisibility?.();
  onArtworkVisibilityChange?.(visible);
}

async function watchVisualVisibility() {
  if (!appWindow) return;
  try {
    await listen("window-render-visibility", (event) => {
      if (typeof event.payload !== "boolean") return;
      ++renderVisibilityRevision;
      nativeRenderVisible = event.payload;
      syncVisualVisibility();
    });
    const revision = renderVisibilityRevision;
    const visible = await invoke("window_render_visible");
    // A restore or hide received during the query is newer than its snapshot.
    if (revision === renderVisibilityRevision) nativeRenderVisible = visible === true;
  } catch (error) {
    if (!renderVisibilityRevision) nativeRenderVisible = true;
    console.warn("Aerowave: could not check window visibility -", error);
  }
  syncVisualVisibility();
}

document.addEventListener("visibilitychange", syncVisualVisibility);
syncVisualVisibility();

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const pad2 = (n) => String(n).padStart(2, "0");
const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const sortCopy = (items, compare) =>
  typeof items.toSorted === "function" ? items.toSorted(compare) : [...items].sort(compare);

function cloneData(value) {
  if (typeof structuredClone === "function") return structuredClone(value);
  const serialized = JSON.stringify(value);
  return serialized === undefined ? undefined : JSON.parse(serialized);
}

function dismissAndroidKeyboard() {
  if (!IS_ANDROID) return;
  const active = document.activeElement;
  if (/^(INPUT|TEXTAREA)$/.test(active?.tagName || "") || active?.isContentEditable) active.blur();
}

if (IS_ANDROID) {
  $$('[data-tauri-drag-region]').forEach((element) => element.removeAttribute("data-tauri-drag-region"));
  $("#build-label").textContent = "Android";
  $("#pane-player").append($("#player-stage"));
  $("#pane-player").append($("#android-quick-access"));
  $("#pane-player").append($("#station-music"));
  $("#pane-player").append($("#player-sleep-timer"));
  $("#station-views").append($("#station-recent"), $("#station-all"));
  $("#station-editor-body").append($("#st-test-row"));
  $("#alarm-editor-body").append($("#al-test-row"));
  $("#station-sort").value = "name";
  $("#station-order-hint").hidden = true;
  $("#tab-player").classList.add("tab", "on");
  $("#tab-player").setAttribute("aria-selected", "true");
  $("#tab-player").tabIndex = 0;
  $("#tab-radio").classList.remove("on");
  $("#tab-radio").setAttribute("aria-selected", "false");
  $("#tab-radio").tabIndex = -1;
  $("#pane-radio").classList.remove("on");
  $("#pane-radio").hidden = true;
  $("#pane-player").classList.add("on");
  $("#pane-player").hidden = false;
  showTrackText("Choose a station or browse the directory.");
}

let state = { stations: [], alarms: [], settings: {} };
let configLoadError = null;
let storageStatus = null;
let visibleStations = [];      // current filtered order, for prev/next
const BACKUP = "\u0000backup";  // marks a track that came from the backup folder
const shuffleFolder = () => state.settings.shuffleFolder || null;

const alarmReadiness = window.AlarmReadiness.create({
  getContext: () => ({
    android: IS_ANDROID, alarms: state.alarms, stations: state.stations, settings: state.settings,
    configError: configLoadError, saving: !!(settingsDirty || pendingSettingsSave || alarmSavePending || androidAlarmPending || setupRestorePending),
    androidAlarmError: androidAlarmReadError, androidSourceError: androidAlarmSourceError,
  }),
  readNext: () => invoke("next_alarm"),
  readPower: () => invoke("power_status"),
  readAndroid: () => androidCommand("get_alarm_state"),
  readConfig: () => invoke("config_location"),
  readStorage: () => invoke("get_storage_status"),
  readFolder: path => folderCommand("folder_info", { path }),
  localTime: atMs => invoke("local_time", { atMs }),
  formatWhen: when => alarmDateLabel(when) + " at " + fmtClock(when, false),
  formatAlarmTime: fmtAlarmTime,
});

// ---------------------------------------------------------------- clock ---

let clockNow = null;
let clockRequest = 0;

function fmtClock(time, withSeconds) {
  const h24 = state.settings.clock24h !== false;
  let h = time.hour;
  let suffix = "";
  if (!h24) {
    suffix = h < 12 ? " AM" : " PM";
    h = h % 12 || 12;
  }
  const core = `${h24 ? pad2(h) : h}:${pad2(time.minute)}`;
  return (withSeconds ? `${core}:${pad2(time.second)}` : core) + suffix;
}

function fmtAlarmTime(hour, minute) {
  return fmtClock({ hour, minute }, false);
}

function fmtDuration(secs) {
  secs = Math.max(0, Math.round(secs));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return `${h}h ${pad2(m)}m`;
  if (m > 0) return `${m}m ${pad2(secs % 60)}s`;
  return `${secs}s`;
}

async function tickClock() {
  const request = ++clockRequest;
  try {
    // The webview may carry older timezone rules than the OS scheduler.
    // Rust supplies wall time; the browser only supplies date language.
    const now = await invoke("local_time");
    if (request !== clockRequest) return;
    clockNow = now;
    $("#tb-clock").textContent = fmtClock(now, true);
    $("#tb-date").textContent = new Date(Date.UTC(now.year, now.month - 1, now.day))
      .toLocaleDateString(undefined, { timeZone: "UTC", weekday: "short", day: "2-digit", month: "short" })
      .toUpperCase();
  } catch {
    if (request !== clockRequest) return;
    clockNow = null;
    $("#tb-clock").textContent = "--:--:--";
    $("#tb-date").textContent = "Clock unavailable";
  }
}

// -------------------------------------------------------------- signals ---

function setStatus(text, lamp) {
  $("#statusline").textContent = text;
  $("#lamp").className = "lamp" + (lamp ? " " + lamp : "");
  if (IS_ANDROID) renderAndroidMiniPlayer();
}

let statusMsgTimer = null;
function say(msg, mood, sticky) {
  const el = $("#status-msg");
  el.textContent = msg;
  el.classList.toggle("bad", mood === "bad");
  el.classList.toggle("good", mood === "good");
  // Announce it too. This one is never cleared, so the reset to Ready is not
  // read out over whatever the user is doing.
  const log = $("#a11y-log");
  if (log) log.textContent = msg;
  clearTimeout(statusMsgTimer);
  // Most of these are passing notices. A few - settings that would not load -
  // must not scroll past while the user is looking at another tab.
  if (sticky) return;
  statusMsgTimer = setTimeout(() => {
    el.textContent = "Ready";
    el.classList.remove("bad", "good");
  }, 6000);
}

function syncSlider(slider, readout, suffix = "") {
  const value = Number(slider.value);
  const min = slider.min === "" || slider.min == null ? 0 : Number(slider.min);
  const max = slider.max === "" || slider.max == null ? 100 : Number(slider.max);
  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  slider.style.setProperty("--fill", pct + "%");
  slider.setAttribute("aria-valuetext", `${value}%`);
  if (readout) readout.textContent = value + suffix;
}

// -------------------------------------------------------------- player ---

const audio = new Audio();
audio.preload = "none";

/**
 * Bumped every time playback is torn down or restarted. Calling pause() (or
 * loading a new source) rejects any play() promise still in flight with an
 * AbortError - which is not a failure, it is this code superseding itself.
 * Without this guard one such rejection cascades: the alarm's fallback
 * aborts the stream, the abort is read as a failure, that starts another
 * fallback, which aborts the first fallback, and so on until it gives up.
 */
let playGeneration = 0;
let mediaLoad = null;
let lastMediaTime = 0;
const STATION_PROGRESS_TIMEOUT_MS = 30_000;

/** Did something newer take over since this attempt started? */
function superseded(generation) {
  return generation !== playGeneration;
}

/** An abort is supersession, not a broken source. */
function isAbort(error) {
  if (!error) return false;
  if (error.name === "AbortError") return true;
  const message = String(error.message || error);
  return /interrupted by a call to pause|interrupted by a new load request/i.test(message);
}

const player = {
  source: null,       // { kind, url, path, title, subtitle, stationId }
  target: 0.8,        // volume we are heading for
  fadeTimer: null,
  pendingFadeSeconds: 0,
  metaTimer: null,
  metadataPoll: null,
  metadataStarted: false, // keep retries from reopening a titleless poll
  retries: 0,
  retryProgressSeconds: 0, // decoded audio since this reconnect began
  retryTimer: null,
  backupAttempts: 0,  // backup tracks that have failed for one ringing alarm
  lastProgress: 0,    // when audio last actually arrived, for the ring watchdog
  resolved: null,     // the station's own stream URL, after any playlist hop
  candidateUrl: null, // the selected playlist entry before its redirects
  hasAlternates: false,
  failedRoutes: new Set(),
  probed: false,      // ...and whether a probe, rather than the station, chose it
  probeError: null,   // broadcaster error to keep if playback never recovers
  directFallbackUrl: null, // exact route approved by a successful local-station probe
  relayed: false,     // is <audio> playing through the local relay?
  streamTitle: false, // has the stream itself named the track? then stop asking
  triedDirect: false, // ...and have we already fallen back off it?
  hls: false,         // is hls.js driving the element instead?
  paused: false,      // held, with the source still on the element, so it can resume
  pendingPosition: null, // local position until its media URL has arrived
  nativeGeneration: null, // Android Media3 session this page is currently showing
  nativeSourceUrl: null,
  trackTitle: null,
  artwork: null,
  windowsMediaArtwork: null,
  get playing() {
    return !!this.source;
  },
};

const ANDROID_AUDIO_PLUGIN = "plugin:android-audio";
let androidStateRequest = 0;
let androidPositionGeneration = null;
let androidPositionMs = null;
let androidReadyGeneration = null;
let androidHandledErrorGeneration = null;
let androidPollTimer = null;
let androidPlaybackStatus = "idle";
let androidPlayPendingGeneration = null;
let androidTransportPending = null;
let androidPlayerReturnPane = null;
let androidNavigateToPane = null;

function androidCommand(command, payload) {
  const name = `${ANDROID_AUDIO_PLUGIN}|${command}`;
  return payload === undefined ? invoke(name) : invoke(name, { payload });
}

function invalidateAndroidStateRequests() {
  androidStateRequest += 1;
}

function resetAndroidPositionSample() {
  androidPositionGeneration = null;
  androidPositionMs = null;
  androidReadyGeneration = null;
}

const stoppedTrackHint = () => "Browse stations or play music from a folder.";

function folderCommand(command, payload) {
  return IS_ANDROID ? androidCommand(command, payload) : invoke(command, payload);
}

const trackUrl = (path) => IS_ANDROID ? path : convertFileSrc(path);

function markPlaying(on) {
  document.body.classList.toggle("playing", on);
  if (!IS_ANDROID && "mediaSession" in navigator) navigator.mediaSession.playbackState = on ? "playing" : "none";
}

function clearTimers() {
  clearInterval(player.fadeTimer);
  stopMetadata();
  clearTimeout(player.retryTimer);
  player.fadeTimer = player.retryTimer = null;
}

function stopPlayback(quiet, { skipNative = false } = {}) {
  playGeneration += 1;
  invalidateAndroidStateRequests();
  if (IS_ANDROID) {
    androidPlaybackStatus = "idle";
    androidPlayPendingGeneration = null;
    androidTransportPending = null;
  }
  if (IS_ANDROID && !skipNative) {
    androidCommand("stop").catch((error) => {
      if (!player.source) {
        setStatus("Stop failed", "error");
        say("Could not stop Android audio: " + String(error), "bad", true);
      }
    });
  }
  // pause/load/destroy can queue events until after the next source is set.
  // Keep those teardown events guarded through the next connection attempt.
  switchingSource = true;
  // Load-bearing: without this an alarm firing while the radio is already
  // playing inherits a fresh timestamp and its watchdog never trips.
  player.lastProgress = 0;
  lastMediaTime = 0;
  clearTimers();
  clearMediaProgressWatchdog();
  closePreparedRelay(mediaLoad?.preparedRelayUrl);
  // Drop the source first: tearing down the element fires events that would
  // otherwise look like a stream failure and start a reconnect.
  player.source = null;
  mediaLoad = null;
  audio.pause();
  audio.loop = false;
  audio.removeAttribute("src");
  audio.load();
  player.retries = 0;
  player.pendingFadeSeconds = 0;
  player.retryProgressSeconds = 0;
  player.paused = false;
  player.pendingPosition = null;
  player.resolved = null;
  player.candidateUrl = null;
  player.hasAlternates = false;
  player.failedRoutes.clear();
  player.probed = false;
  player.probeError = null;
  player.directFallbackUrl = null;
  player.relayed = false;
  player.triedDirect = false;
  player.metadataStarted = false;
  stopHls();
  player.nativeGeneration = null;
  player.nativeSourceUrl = null;
  player.trackTitle = null;
  player.artwork = null;
  player.windowsMediaArtwork = null;
  if (!IS_ANDROID && "mediaSession" in navigator) navigator.mediaSession.metadata = null;
  androidHandledErrorGeneration = null;
  resetAndroidPositionSample();
  markPlaying(false);
  setOrbArt(null);
  if (!quiet) {
    setStatus("Stopped", "");
    $("#np-station").textContent = "Ready to listen";
    showTrackText(stoppedTrackHint());
    $("#np-meta").textContent = "";
  }
  refreshBrowseIndicators();
  refreshStationIndicators();
  if (IS_ANDROID) renderAndroidMiniPlayer();
}

function androidActiveStatus(status) {
  return status === "buffering" || status === "playing" || status === "paused";
}

function restoreAndroidSource(nativeState) {
  if (!androidActiveStatus(nativeState.status)) return false;
  const generation = Number(nativeState.generation);
  if (!Number.isFinite(generation)) return false;
  const local = nativeState.sourceUrl?.startsWith("content://");
  const stored = local ? null : stationById(nativeState.stationId);
  const source = {
    kind: local ? "folder" : "station",
    url: stored?.url || nativeState.stationUrl || nativeState.sourceUrl || "",
    path: local ? nativeState.sourceUrl : undefined,
    folder: nativeState.sourceFolder || null,
    title: nativeState.title || stored?.name || "Live radio",
    subtitle: nativeState.status === "paused" ? "Paused — press Play to resume" : "Playing in the background",
    stationId: nativeState.stationId || stored?.id || null,
    logo: local ? "" : stored?.logo || "",
    hls: nativeState.isHls ?? stored?.hls ?? /\.m3u8(?:\?|$)/i.test(nativeState.sourceUrl || ""),
    hlsUrl: nativeState.isHls ? nativeState.manifestUrl || nativeState.sourceUrl : stored?.hlsUrl,
    nativeRestored: true,
  };
  if (!source.url) return false;

  playGeneration = Math.max(playGeneration, generation);
  resetAndroidPositionSample();
  player.source = source;
  player.nativeGeneration = generation;
  player.nativeSourceUrl = nativeState.sourceUrl;
  androidPlaybackStatus = nativeState.status;
  player.resolved = nativeState.manifestUrl || nativeState.sourceUrl || source.url;
  player.hls = source.hls;
  player.relayed = !local && !source.hls;
  player.target = Number.isFinite(nativeState.volume) ? nativeState.volume : (state.settings.volume ?? 0.8);
  player.paused = nativeState.status === "paused";
  player.retries = 0;
  player.retryProgressSeconds = 0;
  player.lastProgress = 0;
  showNowPlaying(source.title, source.subtitle, "");
  if (typeof nativeState.trackTitle === "string") setTrackTitle(nativeState.trackTitle);
  setOrbArt(source);
  renderStations();
  refreshBrowseIndicators();
  return true;
}

function applyAndroidPlaybackState(nativeState, { allowRestore = false } = {}) {
  if (!IS_ANDROID || !nativeState || typeof nativeState.status !== "string") return false;
  // The native timer can finish with no source left to restore after a reload.
  if (nativeState.sleepTimer) applySleepSnapshot(nativeState.sleepTimer);
  const generation = Number(nativeState.generation);
  if (!Number.isFinite(generation)) return false;

  if (!player.source) {
    if (!allowRestore || !restoreAndroidSource(nativeState)) return false;
  }
  if (player.nativeGeneration !== generation) return false;
  if (nativeState.sourceUrl && nativeState.sourceUrl !== player.source.url &&
      nativeState.sourceUrl.startsWith("content://") && androidActiveStatus(nativeState.status)) {
    restoreAndroidSource(nativeState);
  }
  player.nativeSourceUrl = nativeState.sourceUrl || player.nativeSourceUrl;
  if (player.source.kind === "station" && nativeState.isHls === true && nativeState.manifestUrl) {
    player.resolved = nativeState.manifestUrl;
    player.source.hlsUrl = nativeState.manifestUrl;
  }
  androidPlaybackStatus = nativeState.status;

  if (Number.isFinite(nativeState.volume)) {
    player.target = Math.min(1, Math.max(0, nativeState.volume));
    const volume = Math.round(player.target * 100);
    $("#volume").value = volume;
    syncSlider($("#volume"), $("#volval"));
  }

  if (Object.hasOwn(nativeState, "trackTitle")) {
    player.streamTitle = typeof nativeState.trackTitle === "string";
    setTrackTitle(nativeState.trackTitle || "");
  }

  if (nativeState.status === "idle") {
    stopPlayback(false, { skipNative: true });
    renderStations();
    return true;
  }

  if (nativeState.status === "error") {
    if (androidHandledErrorGeneration === generation) return true;
    androidHandledErrorGeneration = generation;
    player.paused = true;
    markPlaying(false);
    setStatus("Playback unavailable", "error");
    say(nativeState.error || "Android audio stopped unexpectedly", "bad", true);
    return true;
  }

  if (nativeState.status === "paused") {
    player.paused = true;
    markPlaying(false);
    setStatus("Paused", "");
    resetAndroidPositionSample();
    return true;
  }

  player.paused = false;
  markPlaying(true);
  if (nativeState.status === "buffering") {
    resetAndroidPositionSample();
    setStatus("Buffering", "busy");
    return true;
  }

  const position = Math.max(0, Number(nativeState.positionMs) || 0);
  const advanced = androidPositionGeneration === generation && androidPositionMs !== null && position > androidPositionMs;
  androidPositionGeneration = generation;
  androidPositionMs = position;
  if (advanced) {
    androidReadyGeneration = generation;
    player.lastProgress = Date.now();
    player.retries = 0;
    rememberPlayedStation();
  }
  // A live HLS window may slide its position back to zero while Media3 keeps
  // decoding. Once this generation has genuinely advanced, a backward sample
  // alone must not make verified playback look like it is starting again.
  if (androidReadyGeneration === generation) {
    setStatus(player.source.kind === "folder" ? "Playing your music" : "Live radio", "on");
  } else {
    setStatus("Starting audio", "busy");
  }
  return true;
}

async function refreshAndroidPlayback({ allowRestore = false, allowHidden = allowRestore } = {}) {
  if (!IS_ANDROID || androidTransportPending || (document.hidden && !allowHidden)) return;
  const request = ++androidStateRequest;
  try {
    const nativeState = await androidCommand("get_state");
    if (request !== androidStateRequest) return;
    applyAndroidPlaybackState(nativeState, { allowRestore });
  } catch (error) {
    if (request === androidStateRequest && allowRestore) {
      say("Could not reconnect to Android audio: " + String(error), "bad", true);
    }
  }
}

function startAndroidStateSync() {
  if (!IS_ANDROID || androidPollTimer) return;
  androidPollTimer = setInterval(() => {
    if (document.hidden) return;
    refreshAndroidPlayback({ allowRestore: true });
    refreshAndroidAlarms();
  }, 1000);
}

// Android is the authority for delivery, including one-shot disabling while
// this page is absent. Serialize edits and do not let an older poll undo one.
let androidAlarmSnapshot = null;
let androidAlarmRequest = 0;
let androidAlarmPending = 0;
let androidAlarmQueue = Promise.resolve();
let androidAlarmWriteBatch = null;
let androidAlarmReadError = null;
let androidAlarmSourceError = null;
let androidAlarmSourceRequest = 0;
const androidRingPending = new Set();

function setAndroidAlarmError(kind, error) {
  if (error === (kind === "read" ? androidAlarmReadError : androidAlarmSourceError)) return;
  if (kind === "read") androidAlarmReadError = error;
  else androidAlarmSourceError = error;
  alarmReadiness.invalidate();
  renderAndroidAlarmPermissions();
}

function androidAlarmWriteError() {
  if (configLoadError) return "Settings are protected while recovery is needed. Restore a backup or repair settings before changing alarms.";
  return androidAlarmReadError ||
    (!androidAlarmSnapshot ? "Android alarms have not been loaded. Check again in Permissions before changing alarms." : null);
}

function applyAndroidAlarmState(snapshot, { authoritative = true } = {}) {
  if (!snapshot || !Array.isArray(snapshot.alarms)) return;
  // A failed native decode has revision zero and temporary empty defaults.
  // Retain the last confirmed definitions rather than publishing those defaults.
  if (snapshot.error && !snapshot.initialized) {
    if (authoritative) setAndroidAlarmError("read", snapshot.error);
    return;
  }
  if (androidAlarmSnapshot && snapshot.revision < androidAlarmSnapshot.revision) return;
  if (authoritative) setAndroidAlarmError("read", null);
  const alarmsChanged = JSON.stringify(state.alarms) !== JSON.stringify(snapshot.alarms);
  const permissionsChanged = !androidAlarmSnapshot || androidAlarmSnapshot.error !== snapshot.error ||
    JSON.stringify(androidAlarmSnapshot.permissions) !== JSON.stringify(snapshot.permissions);
  androidAlarmSnapshot = snapshot;
  state.alarms = snapshot.alarms;
  if (IS_ANDROID && editingAlarm && androidAlarmDraftState !== null &&
      JSON.stringify(state.alarms.find(alarm => alarm.id === editingAlarm.id)) !== androidAlarmDraftState) {
    androidAlarmDraftStale = true;
  }
  if (alarmsChanged) renderAlarms();
  if (permissionsChanged) renderAndroidAlarmPermissions();
  const nextRing = snapshot.ringing;
  if (!nextRing) {
    if (ringing?.native) {
      ringing = null;
      androidRingError = null;
      closeRingingDialog();
      $("#ring-dismiss").disabled = false;
      $("#ring-snooze").disabled = false;
      renderSleepTimer();
    }
    renderAndroidMiniPlayer();
    return;
  }
  const changed = !ringing?.native || ringing.occurrenceId !== nextRing.occurrenceId;
  if (androidRingError && androidRingError.occurrenceId !== nextRing.occurrenceId) androidRingError = null;
  ringing = { ...nextRing, native: true };
  interruptBackupPreview();
  $("#ring-trigger").textContent = nextRing.trigger === "test" ? "Alarm test"
    : nextRing.trigger === "snooze" ? "Snooze ended" : "Alarm";
  $("#ring-time").textContent = fmtAlarmTime(nextRing.hour, nextRing.minute);
  $("#ring-label").textContent = nextRing.label || "Alarm";
  $("#ring-source").textContent = nextRing.title || "Alarm sound";
  $("#ring-note").textContent = (androidRingError?.occurrenceId === nextRing.occurrenceId ? androidRingError.message : "") ||
    nextRing.note || "";
  $("#ring-snooze-mins").textContent = nextRing.snoozeMins + " min";
  const actionPending = androidRingPending.has(nextRing.occurrenceId);
  $("#ring-dismiss").disabled = actionPending;
  syncRingSnoozeUi(!nextRing.canSnooze, actionPending);
  $("#ringcard").classList.remove("silent");
  openRingingDialog();
  renderSleepTimer();
  renderAndroidMiniPlayer();
  if (changed) $("#ring-dismiss").focus();
}

function renderAndroidAlarmPermissions() {
  const snapshot = androidAlarmSnapshot || {};
  const permissions = snapshot.permissions || {};
  const maker = `${permissions.manufacturer || ""} ${permissions.brand || ""}`;
  const isXiaomi = /xiaomi|redmi|poco/i.test(maker);
  const overlayAccess = permissions.alarmScreenOverlay;
  const overlayUnknown = isXiaomi && overlayAccess !== "granted" && overlayAccess !== "denied";
  const dnd = permissions.dnd || {};
  const dndOn = dnd.active === true;
  const dndUnknown = typeof dnd.active !== "boolean" || (dndOn &&
    dnd.access !== "granted" && dnd.access !== "denied") || (dndOn &&
    [dnd.alarmBypass, dnd.fullScreenSuppressed, dnd.alarmsAllowed, dnd.mediaAllowed]
      .some(value => typeof value !== "boolean"));
  const show = (name, label, detail, tone = "") => {
    const status = $(`#android-${name}-status`);
    status.textContent = label;
    status.classList.toggle("ready", tone === "ready");
    status.classList.toggle("attention", tone === "attention");
    $(`#android-${name}-help`).textContent = detail;
  };

  if (permissions.exact === "denied") {
    show("exact", "Not allowed", "Allow Alarms & reminders so scheduled alarms can ring on time.", "attention");
  } else if (permissions.exact === "granted") {
    show("exact", "Allowed", "Aerowave can schedule alarms at the right time.", "ready");
  } else if (permissions.exact === "notRequired") {
    show("exact", "No extra switch", "This Android version does not require a separate exact-alarm permission.", "ready");
  } else {
    show("exact", "Could not check", "Open Alarms & reminders to check this permission.");
  }

  if (permissions.notifications === "denied") {
    show("notifications", "Off", "Allow notifications so ringing alarms and their controls can be shown.", "attention");
  } else if (permissions.notifications === "granted" || permissions.notifications === "notRequired") {
    show("notifications", "On", "Android allows Aerowave to show alarm notifications and controls.", "ready");
  } else {
    show("notifications", "Could not check", "Open notification settings to check app notifications.");
  }

  if (permissions.alarmChannel === "high") {
    show("channel", "High priority", "Alarm alerts can appear over other apps when Android allows them.", "ready");
  } else if (permissions.alarmChannel === "blocked") {
    show("channel", "Off", "Turn on the Alarms notification category in Android settings.", "attention");
  } else if (permissions.alarmChannel === "quiet") {
    show("channel", "Low priority", "Set the Alarms notification category to high priority so alerts can appear over other apps.", "attention");
  } else if (permissions.alarmChannel === "notCreated") {
    show("channel", "Not created yet", "Android creates this category when the first alarm rings. Check again after a test alarm.");
  } else if (permissions.alarmChannel === "notRequired") {
    show("channel", "No channel needed", "This Android version does not use separate notification categories.", "ready");
  } else {
    show("channel", "Could not check", "Check the Alarms notification category after an alarm has rung.");
  }

  if (dnd.active === false) {
    show("dnd", "Off", "Do Not Disturb is off. If you use it for sleep, review its alarm and media sound exceptions before relying on an alarm.", "ready");
  } else if (dndOn) {
    const details = [];
    if (dnd.fullScreenSuppressed === true) {
      details.push("Do Not Disturb may hide the ringing screen even when alarm sound is allowed.");
    }
    if (dnd.mediaAllowed === false) {
      details.push("Do Not Disturb blocks media sound, which Aerowave uses for alarm audio.");
    }
    if (dnd.alarmsAllowed === false && dnd.alarmBypass !== true) {
      details.push("Alarm alerts are not allowed through Do Not Disturb.");
    }
    if (dndUnknown) details.push("Some Do Not Disturb settings could not be checked.");
    details.push(isXiaomi
      ? "On Xiaomi/Redmi/POCO, check Alarm screen access below and allow background windows in App info → Other permissions. Test a scheduled alarm with the screen off."
      : "Review Do Not Disturb settings, then test a scheduled alarm with the screen off.");
    show("dnd", dndUnknown ? "On · partly unknown" : "On · check alarm screen",
      details.join(" "), "attention");
  } else {
    show("dnd", "Could not check", "Open Do Not Disturb settings to check alarm and media sound exceptions. Test a scheduled alarm with the screen off.");
  }

  $("#android-alarm-screen-row").hidden = !isXiaomi;
  if (isXiaomi) {
    if (overlayAccess === "granted") {
      show("alarm-screen", "Allowed", "Display over other apps is on. Aerowave can request the alarm screen for a scheduled ring with Do Not Disturb on and the screen off. Test it on this phone.", "ready");
    } else if (overlayAccess === "denied") {
      show("alarm-screen", "Needs access", dndOn
        ? "Allow Display over other apps so Aerowave can request the alarm screen while Do Not Disturb is on and the screen is off. If Android lists apps, select Aerowave. No overlay window is drawn."
        : "Optional while Do Not Disturb is off. Allow Display over other apps before using DND with screen-off alarms. If Android lists apps, select Aerowave. No overlay window is drawn.",
      dndOn ? "attention" : "");
    } else {
      show("alarm-screen", "Unknown", "Could not check Display over other apps access. Open alarm screen access to review it; if Android lists apps, select Aerowave.");
    }
  }

  if (permissions.fullScreen === "denied") {
    show("fullscreen", "Off", "Allow full-screen alarms to open the ringing screen from the lock screen.", "attention");
  } else if (permissions.fullScreen === "granted") {
    show("fullscreen", "Allowed", "Android allows full-screen alarms. The phone may still have another lock-screen restriction.", "ready");
  } else if (permissions.fullScreen === "notRequired") {
    show("fullscreen", "No extra switch", "This Android version has no separate full-screen alarm switch. Test with the screen off.", "ready");
  } else {
    show("fullscreen", "Could not check", "Open app settings and test an alarm with the screen off.");
  }
  $("#android-fullscreen-action").textContent = permissions.fullScreen === "notRequired"
    ? "Open app info" : "Open full-screen access";

  if (permissions.batteryOptimized === true) {
    show("battery", "Optimization on", "Review battery restrictions if alarms or background audio stop on this phone.", "attention");
  } else if (permissions.batteryOptimized === false) {
    show("battery", "Exempt", "Android battery optimization exemption is on. Your phone may have other limits.", "ready");
  } else {
    show("battery", "Could not check", "Open battery settings to review background restrictions.");
  }

  $("#android-phone-help").textContent = isXiaomi
    ? "On Xiaomi/Redmi/POCO, open App info → Other permissions. Allow Show on Lock screen and Open new windows while running in the background. Aerowave cannot read these switches."
    : "Some phones add lock-screen, background start, or auto-start limits. Review App info and battery settings; Aerowave cannot read these phone-specific switches.";

  const required = [];
  if (permissions.exact === "denied") required.push("Alarms & reminders");
  if (permissions.notifications === "denied") required.push("notifications");
  if (permissions.alarmChannel === "blocked" || permissions.alarmChannel === "quiet") required.push("Alarm alerts");
  if (permissions.fullScreen === "denied") required.push("full-screen access");
  if (isXiaomi && dndOn && overlayAccess === "denied") required.push("Display over other apps for the alarm screen");
  if (dndOn && dnd.mediaAllowed === false) required.push("Do Not Disturb media sound");
  if (dndOn && dnd.alarmsAllowed === false && dnd.alarmBypass !== true) required.push("Do Not Disturb alarm alerts");
  const incomplete = !permissions.exact || !permissions.notifications || !permissions.alarmChannel ||
    !permissions.fullScreen || typeof permissions.batteryOptimized !== "boolean" || dndUnknown || overlayUnknown;
  const summary = required.length ? "Needs attention: " + required.join(", ") + "."
    : incomplete ? "Some Android settings could not be checked. Review the rows below."
    : dndOn ? "Do Not Disturb is on. Test a scheduled alarm with the screen off to check the ringing screen and sound."
    : permissions.alarmChannel === "notCreated"
      ? "Core alarm access looks ready. Run a test alarm to create its alert category, then check again."
    : permissions.batteryOptimized === true
      ? "Android alarm access looks ready. Review battery use and phone-specific settings, then test with the screen off."
      : "Android alarm access looks ready. Check phone-specific settings and test with the screen off.";
  const setupError = androidAlarmReadError || snapshot.error || androidAlarmSourceError;
  const retryHelp = setupError ? `${setupError} ${configLoadError
    ? "Restore a backup or repair settings before changing setup."
    : "Use Retry alarm setup in Permissions before relying on alarms."}` : null;
  $("#android-alarm-status").textContent = retryHelp || summary;
  $("#android-alarm-status").classList.toggle("warn", !!setupError || !!required.length || incomplete || dndOn);
  $("#android-alarm-hint").textContent = retryHelp || (required.length
    ? "Review Android permissions in Settings before relying on alarms."
    : dndOn ? "Review Do Not Disturb settings, then test a scheduled alarm with the screen off."
    : "Check phone-specific settings in Settings, then test an alarm with the screen off.");
  $("#android-permissions-refresh").textContent = setupError ? "Retry alarm setup" : "Check again";
}

async function refreshAndroidAlarms({ initialize = false, reportError = false, retrySources = false } = {}) {
  if (!IS_ANDROID || androidAlarmPending || (document.hidden && !initialize)) return;
  const request = ++androidAlarmRequest;
  let readSucceeded = false;
  try {
    const snapshot = await androidCommand("get_alarm_state");
    if (request !== androidAlarmRequest || androidAlarmPending) return;
    if (!snapshot || !Array.isArray(snapshot.alarms)) throw new Error("Android alarm state is unavailable");
    readSucceeded = true;
    if ((initialize || retrySources) && !snapshot.initialized && !snapshot.error) {
      if (configLoadError) applyAndroidAlarmState(snapshot);
      else {
        androidAlarmSnapshot = snapshot;
        setAndroidAlarmError("read", null);
        await syncAndroidAlarms(true);
      }
    } else {
      applyAndroidAlarmState(snapshot);
      // Repair a source/settings save whose native update failed previously,
      // without overwriting native one-shot or snooze decisions.
      if ((initialize || (retrySources && (androidAlarmSourceError || snapshot.error))) && snapshot.initialized && !configLoadError)
        await syncAndroidAlarms(false);
    }
    refreshNextAlarm();
  } catch (error) {
    if (readSucceeded) return;
    if (request !== androidAlarmRequest || androidAlarmPending) return;
    setAndroidAlarmError("read", "Could not confirm Android alarms: " + String(error));
    if (initialize) setAndroidAlarmError("source", "Station and backup settings have not been checked against Android.");
    renderAlarms();
    refreshNextAlarm();
    if (initialize) say("Could not load Android alarms: " + String(error), "bad", true);
    else if (reportError) say("Could not check Android settings: " + String(error), "bad");
  }
}

function syncAndroidAlarms(includeAlarms = false, alarms = state.alarms) {
  const error = configLoadError || androidAlarmReadError;
  const request = ++androidAlarmSourceRequest;
  const operation = error ? Promise.reject(new Error(androidAlarmWriteError()))
    : writeAndroidAlarms("sync_alarms", cloneData({
      ...(includeAlarms ? { alarms } : {}),
      stations: state.stations,
      backupFolder: state.settings.backupFolder || null,
    }));
  return operation.then(snapshot => {
    if (request === androidAlarmSourceRequest) setAndroidAlarmError("source", null);
    return snapshot;
  }, error => {
    if (request === androidAlarmSourceRequest) setAndroidAlarmError("source",
      (includeAlarms ? "Android alarm setup could not be saved: "
        : "Saved station and backup changes have not reached Android: ") + String(error));
    throw error;
  });
}

function writeAndroidAlarms(command, payload) {
  if (androidAlarmReadError)
    return Promise.reject(new Error(androidAlarmWriteError()));
  if (!androidAlarmPending) {
    androidAlarmWriteBatch = { revision: androidAlarmSnapshot?.revision ?? 0, error: null };
  }
  const batch = androidAlarmWriteBatch;
  const request = ++androidAlarmRequest;
  androidAlarmPending += 1;
  const operation = androidAlarmQueue.then(async () => {
    if (batch.error) throw batch.error;
    try {
      // Carry revisions from our own serialized writes, including source-only
      // saves whose UI reply is superseded. An external native change still
      // fails the comparison and invalidates the remaining stale edits.
      const snapshot = await androidCommand(command, { ...payload, expectedRevision: batch.revision });
      batch.revision = snapshot.revision;
      return snapshot;
    } catch (error) {
      batch.error = error;
      throw error;
    }
  });
  androidAlarmQueue = operation.catch(() => {});
  return operation.then(snapshot => {
    if (request === androidAlarmRequest) applyAndroidAlarmState(snapshot);
    return snapshot;
  }).finally(() => {
    androidAlarmPending -= 1;
    if (!androidAlarmPending) refreshAndroidAlarms();
  });
}

let androidRingError = null;

async function androidRingAction(command) {
  const ring = ringing;
  if (!ring?.native || androidRingPending.has(ring.occurrenceId)) return;
  if (androidRingError?.occurrenceId === ring.occurrenceId) androidRingError = null;
  androidRingPending.add(ring.occurrenceId);
  $("#ring-snooze").disabled = $("#ring-dismiss").disabled = true;
  try {
    const snapshot = await androidCommand(command, { id: ring.alarmId, occurrenceId: ring.occurrenceId });
    applyAndroidAlarmState(snapshot);
    await refreshAndroidPlayback({ allowRestore: true });
    refreshNextAlarm();
  } catch (error) {
    if (ringing?.native && ringing.occurrenceId === ring.occurrenceId) {
      const message = "Could not change the alarm: " + String(error);
      androidRingError = { occurrenceId: ring.occurrenceId, message };
      $("#ring-note").textContent = message;
      say(message, "bad", true);
    }
    await refreshAndroidAlarms();
  } finally {
    androidRingPending.delete(ring.occurrenceId);
    if (androidAlarmSnapshot) applyAndroidAlarmState(androidAlarmSnapshot, { authoritative: false });
  }
}

/** Ramp the element volume up to `player.target` over `seconds`. */
function fadeTo(target, seconds) {
  clearInterval(player.fadeTimer);
  player.target = target;
  if (!seconds || seconds <= 0) {
    audio.volume = target;
    return;
  }
  const started = Date.now();
  const from = Math.min(target, 0.02);
  audio.volume = from;
  player.fadeTimer = setInterval(() => {
    const t = Math.min(1, (Date.now() - started) / (seconds * 1000));
    // ease-in: quiet for longer, then arrive
    const v = from + (target - from) * t * t;
    audio.volume = Math.min(1, Math.max(0, v));
    if (t >= 1) {
      clearInterval(player.fadeTimer);
      player.fadeTimer = null;
    }
  }, 120);
}

/**
 * Ramp the element volume down to silence over `seconds`.
 *
 * The curve is the fade-in's mirrored: away quickly while it is still loud,
 * where a change in level is least noticeable, then a long quiet tail. The
 * caller decides what happens at the end - this only moves the knob, so a
 * fade that gets cancelled halfway cannot take the ending with it.
 */
function fadeOut(seconds, now = Date.now) {
  clearInterval(player.fadeTimer);
  const from = audio.volume;
  const started = now();
  player.fadeTimer = setInterval(() => {
    const t = Math.min(1, (now() - started) / (seconds * 1000));
    const away = 1 - t;
    audio.volume = Math.min(1, Math.max(0, from * away * away));
    if (t < 1) return;
    clearInterval(player.fadeTimer);
    player.fadeTimer = null;
  }, 120);
}

/**
 * Will the player actually decode this? The Rust probe only proves the
 * server answers - plenty of stations serve a perfectly good HTTP response
 * that the media element then refuses. This is the check that counts.
 */
let hlsScriptPromise = null;
function ensureHls() {
  const existing = typeof Hls !== "undefined" ? Hls : globalThis.Hls;
  if (existing) return Promise.resolve(existing);
  if (!hlsScriptPromise) {
    hlsScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "vendor/hls.min.js";
      script.addEventListener("load", () => {
        const loaded = typeof Hls !== "undefined" ? Hls : globalThis.Hls;
        if (loaded) resolve(loaded);
        else {
          hlsScriptPromise = null;
          reject(new Error("HLS support could not initialize"));
        }
      }, { once: true });
      script.addEventListener("error", () => {
        hlsScriptPromise = null;
        script.remove?.();
        reject(new Error("could not load HLS player"));
      }, { once: true });
      (document.head || document.documentElement || document.body).append(script);
    });
  }
  return hlsScriptPromise;
}

function openRingingDialog() {
  const overlay = $("#ringing");
  if (typeof overlay.showModal === "function") {
    if (!overlay.open) overlay.showModal();
  } else {
    overlay.open = true;
  }
}

function closeRingingDialog() {
  const overlay = $("#ringing");
  if (typeof overlay.close === "function") {
    if (overlay.open) overlay.close();
  } else {
    overlay.open = false;
  }
}

function canDecode(url, timeoutMs = 9000, {
  hls = false, signal, source = { kind: "station" }, directFallbackAllowed = false, relayUrl = null,
  hlsBase: preparedHlsBase = null,
} = {}) {
  return new Promise((resolve) => {
    const probe = new Audio();
    probe.preload = "auto";
    probe.muted = true;
    let settled = false;
    let decoder = null;
    let base = preparedHlsBase;
    let timer = null;
    let relayed = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (decoder) {
        try { decoder.destroy(); } catch { /* an errored decoder may already be detached */ }
      }
      if (base) closeHlsSession(base);
      probe.pause();
      probe.removeAttribute("src");
      probe.load();
      closePreparedRelay(relayUrl);
      resolve(result);
    };
    const abort = () => done({ ok: false, cancelled: true });
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    probe.addEventListener("canplay", () => done({ ok: true }));
    probe.addEventListener("loadeddata", () => {
      if (probe.readyState >= 3) done({ ok: true });
    });
    probe.addEventListener("error", () => {
      const code = probe.error ? probe.error.code : 0;
      if (!settled && code === 4 && relayed && directFallbackAllowed === true) {
        relayed = false;
        probe.src = url;
        probe.load();
        startProbe();
        return;
      }
      done({
        ok: false,
        reason: code === 4 ? "the player could not load or decode this stream" : "media error " + code,
      });
    });
    const startProbe = () => {
      if (settled) return;
      const attemptUrl = probe.src;
      if (probe.readyState >= 3) done({ ok: true });
      else probe.play().catch((e) => {
        if (probe.src === attemptUrl && !isAbort(e)) done({ ok: false, reason: String(e.message || e) });
      });
    };
    timer = setTimeout(() => done({ ok: false, reason: "no audio within " + Math.round(timeoutMs / 1000) + "s" }), timeoutMs);
    const connect = async () => {
      if (hls) {
        const HlsLib = (typeof Hls !== "undefined" && Hls) || await ensureHls().catch(() => null);
        if (settled) return;
        if (!HlsLib || !HlsLib.isSupported()) {
          done({ ok: false, reason: "this build cannot play HLS" });
          return;
        }
        if (!base) {
          const opened = await invoke("hls_session", { url });
          if (settled) { if (opened) closeHlsSession(opened); return; }
          base = opened;
        }
        if (!base) { done({ ok: false, reason: "could not open an HLS session" }); return; }
        decoder = new HlsLib({ enableWorker: false, loader: relayLoader(HlsLib.DefaultConfig.loader, base) });
        decoder.on(HlsLib.Events.ERROR, (_event, data) => {
          if (data?.fatal) done({ ok: false, reason: "HLS " + (data.details || data.type || "error") });
        });
        decoder.loadSource(url);
        decoder.attachMedia(probe);
      } else {
        const playUrl = relayUrl || await playable(source, url, { directFallbackAllowed, quiet: true });
        if (settled) return;
        relayed = source.kind === "station" && playUrl !== url;
        probe.src = playUrl;
        probe.load();
      }
      startProbe();
    };
    connect().catch((e) => done({ ok: false, reason: String(e.message || e) }));
  });
}

let stationTest = null;
function cancelStationTest() {
  stationTest?.abort();
  stationTest = null;
}

function showTrackText(text) {
  const track = $("#np-track");
  track.textContent = text || "";
  track.title = track.textContent;
}

function displayStationUrl(value) {
  const text = String(value || "");
  try {
    const url = new URL(text);
    if (url.username || url.password) {
      url.username = url.password = "";
      return url.href;
    }
  } catch { /* A failed browser source need not be a valid URL. */ }
  return text;
}

function showNowPlaying(title, sub, meta) {
  $("#np-station").textContent = title || "";
  showTrackText(sub);
  if (meta !== undefined) $("#np-meta").textContent = meta || "";
  updateMediaMetadata();
  if (IS_ANDROID) renderAndroidMiniPlayer();
}

let linuxMediaArtwork = null;
let linuxMediaArtworkTask = Promise.resolve();

function publishLinuxMediaArtwork(source, picture) {
  if (!IS_LINUX_WEBVIEW ||
      (linuxMediaArtwork?.source === source && linuxMediaArtwork?.picture === picture)) return;
  const artwork = { source, picture, url: null };
  linuxMediaArtwork = artwork;
  // Linux media controls open the URL in another process. Serialize token
  // replacement so a delayed upload cannot retire a newer cover.
  linuxMediaArtworkTask = linuxMediaArtworkTask.then(async () => {
    if (linuxMediaArtwork !== artwork) return;
    try {
      artwork.url = await invoke("media_artwork_url", { picture });
      if (linuxMediaArtwork === artwork && player.source === source) updateMediaMetadata();
    } catch { /* Audio and title updates work without artwork. */ }
  });
}

function updateMediaMetadata() {
  // Android's foreground service owns its media session even with no page.
  if (!IS_ANDROID && "mediaSession" in navigator && window.MediaMetadata) {
    const title = $("#np-station").textContent;
    const sub = player.source?.kind === "station"
      ? (state.settings.showMetadata === false ? "" : player.trackTitle)
      : $("#np-track").textContent;
    const track = /^[\s.…]*$/.test(sub || "") ? "" : sub;
    const picture = IS_LINUX_WEBVIEW
      ? (linuxMediaArtwork?.source === player.source ? linuxMediaArtwork?.url : null)
      : player.artwork;
    const artwork = player.windowsMediaArtwork || (picture ? { src: picture, type: "image/png" } : null);
    navigator.mediaSession.metadata = player.source && title
      ? new window.MediaMetadata({ title: track || title, artist: track ? title : "",
          artwork: artwork ? [artwork] : [] })
      : null;
  }
}

function setTrackTitle(title) {
  player.trackTitle = String(title || "").trim();
  const source = player.source;
  if (!source) return;
  showTrackText(source.kind === "station" && state.settings.showMetadata === false
    ? displayStationUrl(source.url) : player.trackTitle);
  updateMediaMetadata();
  if (IS_ANDROID) renderAndroidMiniPlayer();
}

function refreshMetadataPreference() {
  const source = player.source;
  if (source?.kind !== "station") return;
  setTrackTitle(player.trackTitle);
  if (IS_ANDROID && player.nativeGeneration !== null) {
    androidCommand("set_metadata_enabled", {
      generation: player.nativeGeneration, sourceUrl: player.nativeSourceUrl || source.url,
      enabled: state.settings.showMetadata !== false,
    }).catch(() => {});
  }
  if (state.settings.showMetadata === false) {
    stopMetadata();
  } else if (!player.hls && !source.hls) {
    startMetadata(source);
  }
}

/*
 * HLS.
 *
 * WebView2 will not play an .m3u8 by itself - it reads the playlist, reports
 * metadata, and then stalls at readyState 1 for ever. hls.js does the work
 * instead: it fetches the playlists and segments over XHR, demuxes MPEG-TS or
 * ADTS, and feeds the result to the element through Media Source Extensions.
 *
 * Every one of those fetches goes through Rust, the same as ordinary audio,
 * and for the same reason - the request headers are ours to choose. But not
 * through the loopback relay: XHR is not a media load, so it needs CORS and an
 * origin the page is allowed to reach, and reaching a loopback port would have
 * meant opening the policy to `http://127.0.0.1:*` - every service on this
 * machine that happens to be bound to loopback. A Tauri custom protocol is one
 * static origin instead, and no other process on the machine can knock on it.
 * See src-tauri/src/hls.rs.
 */

let hlsPlayer = null;
let hlsBase = null;
/** Titles read out of the segments, waiting for playback to reach them. */
let hlsTitles = [];
/** What the demuxer says it is actually decoding, for the third line. */
let hlsCodec = null;

function b64url(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The loader hls.js uses for every fetch it makes.
 *
 * Two things it must get right. It copies the context rather than editing it,
 * because hls.js indexes in-flight loads by `context.url` and would lose track
 * of its own requests. And it puts the broadcaster's URL back into
 * `response.url` before handing the reply on, because hls.js resolves every
 * relative URI in a playlist against that - point it at us and the next
 * request would be for a segment relative to our own origin.
 */
function relayLoader(Base, base) {
  return class extends Base {
    load(context, config, callbacks) {
      const upstream = context.url;
      let url = base + "?u=" + b64url(upstream);
      // hls.js uses an exclusive end; HTTP byte ranges use an inclusive one.
      // Carry it in the URL because the custom protocol reads this parameter.
      if (Number.isSafeInteger(context.rangeStart) && context.rangeStart >= 0 &&
          Number.isSafeInteger(context.rangeEnd) && context.rangeEnd > context.rangeStart) {
        url += "&r=" + context.rangeStart + "-" + (context.rangeEnd - 1);
      }
      const proxied = Object.assign({}, context, { url });
      const wrapped = Object.assign({}, callbacks, {
        onSuccess: (response, stats, _ctx, networkDetails) => {
          let final = null;
          try {
            final = networkDetails && networkDetails.getResponseHeader
              ? networkDetails.getResponseHeader("X-Aerowave-Final")
              : null;
          } catch { /* not an XHR we can read headers off */ }
          response.url = final || upstream;
          callbacks.onSuccess(response, stats, context, networkDetails);
        },
        onError: (error, _ctx, networkDetails, stats) =>
          callbacks.onError(error, context, networkDetails, stats),
        onTimeout: (stats, _ctx, networkDetails) =>
          callbacks.onTimeout(stats, context, networkDetails),
      });
      if (callbacks.onProgress) {
        wrapped.onProgress = (stats, _ctx, data, networkDetails) =>
          callbacks.onProgress(stats, context, data, networkDetails);
      }
      super.load(proxied, config, wrapped);
    }
  };
}

/**
 * ID3v2 out of a segment. hls.js parses these internally but does not export
 * the parser, and its own has two faults worth avoiding: it decodes every text
 * frame as UTF-8 whatever the encoding byte says, and it reads ID3v2.3 frame
 * sizes as synchsafe when they are plain big-endian - one frame of 128 bytes
 * or more and the rest of the tag is misread.
 */
function id3Text(body) {
  if (!body.length || body[0] > 3) return null;
  const encoding = body[0];
  const bigEndian = encoding === 2 || (encoding === 1 && body[1] === 0xfe && body[2] === 0xff);
  const label = encoding === 0 ? "iso-8859-1" : encoding === 3 ? "utf-8"
    : bigEndian ? "utf-16be" : "utf-16le";
  const data = body.subarray(1);
  return new TextDecoder(label).decode(data).replace(/\0+$/, "").replace(/\0+/g, " / ").trim();
}

function id3Size(bytes, at, sync = true, count = 4) {
  if (at + count > bytes.length) return -1;
  let size = 0;
  for (let i = 0; i < count; i++) {
    if (sync && bytes[at + i] > 127) return -1;
    size = size * (sync ? 128 : 256) + bytes[at + i];
  }
  return size;
}

function id3Unescape(bytes) {
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    out[n++] = bytes[i];
    if (bytes[i] === 255 && bytes[i + 1] === 0) i++;
  }
  return out.subarray(0, n);
}

function readId3(bytes) {
  const found = {};
  let at = 0;
  // One sample can hold several tags end to end - the RFC 8216 timestamp tag
  // and then the broadcaster's own.
  while (at + 10 <= bytes.length && bytes[at] === 0x49 && bytes[at + 1] === 0x44 && bytes[at + 2] === 0x33) {
    const major = bytes[at + 3];
    const flags = bytes[at + 5];
    const size = id3Size(bytes, at + 6);
    const end = at + 10 + size;
    if (size < 0 || end > bytes.length) break;
    let body = bytes.subarray(at + 10, end);
    at = end + (major === 4 && (flags & 0x10) ? 10 : 0);
    if (major < 2 || major > 4 || size > 1024 * 1024 || (major === 2 && (flags & 0x40))) continue;
    // v2.3 sizes describe the original frame; v2.4 sizes include escaping.
    if (major < 4 && (flags & 0x80)) body = id3Unescape(body);
    let p = 0;
    if (major >= 3 && (flags & 0x40)) {
      const ext = id3Size(body, 0, major === 4);
      if (ext < 6) continue;
      p = ext + (major === 3 ? 4 : 0);
      if (p > body.length) continue;
    }
    const headerSize = major === 2 ? 6 : 10;
    while (p + headerSize <= body.length && body[p] !== 0) {
      const id = String.fromCharCode(...body.subarray(p, p + (major === 2 ? 3 : 4)));
      const frameSize = id3Size(body, p + (major === 2 ? 3 : 4), major === 4, major === 2 ? 3 : 4);
      if (frameSize <= 0 || p + headerSize + frameSize > body.length) break;
      const format = major === 2 ? 0 : body[p + 9];
      let frame = body.subarray(p + headerSize, p + headerSize + frameSize);
      p += headerSize + frameSize;
      // Compressed/encrypted frames need a decoder; never display their bytes.
      if ((major === 3 && (format & 0xc0)) || (major === 4 && (format & 0x0c))) continue;
      if (major === 4 && ((flags & 0x80) || (format & 2))) frame = id3Unescape(frame);
      let skip = (format & (major === 4 ? 0x40 : 0x20)) ? 1 : 0;
      if (major === 4 && (format & 1)) {
        if (id3Size(frame, skip) < 0) continue;
        skip += 4;
      }
      const key = id === "TT2" ? "TIT2" : id === "TP1" ? "TPE1" : id;
      if (key === "TIT2" || key === "TPE1") {
        const text = id3Text(frame.subarray(skip));
        if (text !== null) found[key] = text;
      }
    }
  }
  return found;
}

/** Tear down an Hls instance and let Rust forget the session. */
function stopHls() {
  hlsTitles = [];
  hlsCodec = null;
  if (hlsPlayer) {
    switchingSource = true;
    const old = hlsPlayer;
    hlsPlayer = null;
    try {
      old.destroy();
    } catch { /* already gone */ }
  }
  if (hlsBase) {
    closeHlsSession(hlsBase);
    hlsBase = null;
  }
  player.hls = false;
}

function closeHlsSession(base) {
  const session = base.split("/").pop();
  invoke("hls_close", { session }).catch(() => {});
}

function closePreparedRelay(relayUrl) {
  if (relayUrl) invoke("relay_close", { relayUrl }).catch(() => {});
}

function closePreparedStation(info) {
  closePreparedRelay(info?.relayUrl);
  if (info?.hlsBase) closeHlsSession(info.hlsBase);
}

function prepareDesktopStation(url, { quiet = false, skipUrls = [] } = {}) {
  return invoke("probe_stream", { url, wantTitle: false, prepareRelay: true, quiet, skipUrls });
}

function applyStationRoute(source, info) {
  player.resolved = info.url;
  player.candidateUrl = info.candidateUrl || info.url;
  player.probed = true;
  player.hasAlternates = info.hasAlternates === true;
  player.directFallbackUrl = info.directFallbackAllowed === true ? info.url : null;
  source.hls = !!info.hls;
  source.hlsUrl = source.hls ? info.url : null;
  if (!IS_ANDROID) setOrbArt(source);
}

/**
 * Point hls.js at a playlist. Returns false when it could not start, having
 * already said why.
 */
async function startHls(source, url, generation, base = null) {
  const prepared = !!base;
  const current = () => !superseded(generation) && player.source === source && !player.paused && !givingUp;
  if (!current()) {
    if (base) closeHlsSession(base);
    return false;
  }
  switchingSource = true;
  stopMetadata();
  player.metadataStarted = false;
  player.streamTitle = false;
  player.relayed = false;
  const HlsLib = (typeof Hls !== "undefined" && Hls) || await ensureHls().catch(() => null);
  if (!current()) {
    if (base) closeHlsSession(base);
    return false;
  }
  if (!HlsLib || !HlsLib.isSupported()) {
    if (base) closeHlsSession(base);
    failure("this build cannot play HLS", { fatal: true });
    return false;
  }
  if (!base) {
    try {
      base = await invoke("hls_session", { url });
    } catch { /* falls through to the null check */ }
  }
  if (!current()) {
    if (base) closeHlsSession(base);
    return false;
  }
  if (!base) {
    failure("could not open an HLS session", { fatal: true });
    return false;
  }
  hlsBase = base;

  let hls;
  try {
    // The default worker starts from a blob: URL, which the app's policy
    // refuses. Keep this audio stream's demuxer on the main thread.
    hls = new HlsLib({ enableWorker: false, loader: relayLoader(HlsLib.DefaultConfig.loader, base) });
  } catch (error) {
    stopHls();
    failure(String(error));
    return false;
  }
  hlsPlayer = hls;
  player.hls = true;
  const load = beginMediaLoad();
  load.preparedHls = prepared;

  hls.on(HlsLib.Events.ERROR, (_event, data) => {
    if (hlsPlayer !== hls || superseded(generation) || player.source !== source) return;
    // hls.js spends its own retry budget - two for a playlist, six for a
    // fragment - before it calls anything fatal, so by here it has already
    // tried. Non-fatal errors are its business, not ours.
    if (!data || !data.fatal) return;
    failMediaLoad(load, "HLS " + (data.details || data.type || "error"));
  });

  hls.on(HlsLib.Events.FRAG_PARSING_METADATA, (_event, data) => {
    if (hlsPlayer !== hls || load.failed || !data?.samples) return;
    for (const sample of data.samples) {
      if (!sample || !sample.data) continue;
      const tags = readId3(sample.data);
      const title = [tags.TPE1, tags.TIT2].filter(Boolean).join(" — ");
      // These arrive when the segment is parsed, which is up to half a minute
      // before it is audible, so they queue against the playback clock rather
      // than going straight on screen.
      if (Number.isFinite(sample.pts) && (Object.hasOwn(tags, "TIT2") || Object.hasOwn(tags, "TPE1"))) {
        hlsTitles.push({ at: sample.pts, title });
      }
    }
    hlsTitles.sort((a, b) => a.at - b.at);
  });

  // startMetadata() is skipped for HLS - the poll asks probe_stream, and an
  // .m3u8 resolves with no name, bitrate or genre to report. hls.js has been
  // told all of it by the playlist, so the third line comes from there instead.
  const showLevel = () => {
    if (hlsPlayer !== hls || load.failed) return;
    const levels = hls.levels || [];
    const level = levels[hls.currentLevel >= 0 ? hls.currentLevel : 0];
    const bits = [];
    // A master playlist declares BANDWIDTH; a bare media playlist declares
    // nothing at all, which is most radio, so neither of these is a given.
    if (level && level.bitrate) bits.push(Math.round(level.bitrate / 1000) + " kbps");
    const codec = (level && level.audioCodec) || hlsCodec;
    if (codec) bits.push(codec);
    bits.push("HLS");
    $("#np-meta").textContent = bits.join("  ·  ");
  };
  hls.on(HlsLib.Events.MANIFEST_PARSED, showLevel);
  hls.on(HlsLib.Events.LEVEL_SWITCHED, showLevel);
  // The playlist may say nothing about the codec; the demuxer always knows.
  hls.on(HlsLib.Events.BUFFER_CODECS, (_event, data) => {
    if (hlsPlayer !== hls) return;
    if (data && data.audio && data.audio.codec) hlsCodec = data.audio.codec;
    showLevel();
  });

  try {
    hls.loadSource(url);
    hls.attachMedia(audio);
  } catch (error) {
    failMediaLoad(load, String(error));
    return false;
  }
  return true;
}

/**
 * What to hand <audio>.
 *
 * Ordinary stations go through the loopback relay. A media element cannot
 * choose its request headers or strip ICY blocks. Rust presents Aerowave's
 * measured User-Agent and resolves playlists, redirects and Shoutcast v1 on
 * the way past. See src-tauri/src/relay.rs.
 *
 * WebKitGTK cannot reliably play files from the asset protocol, so Linux
 * serves files already granted by the picker through the same listener.
 * Other platforms keep the asset URL. Desktop direct playback requires a
 * successful probe authorizing the submitted local station's resolved route.
 */
async function playable(source, url, { directFallbackAllowed = false, quiet = false } = {}) {
  if (source.kind === "folder" && source.path) {
    if (IS_ANDROID) return source.path;
    return await invoke("local_file_url", { path: source.path }) || url;
  }
  if (source.kind !== "station") return url;
  try {
    const request = { url: source.url || url };
    if (quiet) request.quiet = true;
    const relayed = await invoke("relay_url", request);
    if (relayed) return relayed;
    throw new Error("The station relay is unavailable");
  } catch (error) {
    if (IS_ANDROID || directFallbackAllowed === true) return url;
    throw error;
  }
}

async function startAndroidPlayback(source, sourceUrl, useHls, generation, volume, sleepRevision) {
  let playUrl = sourceUrl;
  if (!useHls) {
    try {
      playUrl = await playable(source, sourceUrl);
    } catch (error) {
      if (!superseded(generation) && player.source === source) failure(String(error));
      return false;
    }
  }
  if (superseded(generation) || player.source !== source || player.paused || givingUp) return false;

  player.relayed = !useHls && playUrl !== sourceUrl;
  player.hls = useHls;
  player.nativeGeneration = generation;
  player.nativeSourceUrl = player.relayed ? source.url : sourceUrl;
  androidPlayPendingGeneration = generation;
  androidHandledErrorGeneration = null;
  resetAndroidPositionSample();
  invalidateAndroidStateRequests();
  try {
    const nativeState = await androidCommand("play", {
      url: playUrl,
      sourceUrl: player.nativeSourceUrl,
      stationUrl: source.kind === "station" ? source.url : null,
      title: source.title || "Live radio",
      stationId: source.stationId || null,
      volume,
      generation,
      isHls: useHls,
      sleepRevision,
      sourceFolder: source.folder === BACKUP ? state.settings.backupFolder : source.folder || null,
      backupFolder: state.settings.backupFolder || null,
      showMetadata: state.settings.showMetadata !== false,
      artworkDataUrl: player.artwork,
    });
    if (superseded(generation) || player.source !== source || player.nativeGeneration !== generation) return false;
    if (nativeState?.status === "idle") {
      if (nativeState.sleepTimer) applySleepSnapshot(nativeState.sleepTimer);
      stopPlayback(true, { skipNative: true });
      return false;
    }
    applyAndroidPlaybackState(nativeState);
    syncAndroidArtwork(source);
    return nativeState?.status !== "error" && nativeState?.status !== "idle";
  } catch (error) {
    if (!superseded(generation) && player.source === source) failure(String(error));
    return false;
  } finally {
    if (androidPlayPendingGeneration === generation) {
      androidPlayPendingGeneration = null;
      renderAndroidMiniPlayer();
    }
  }
}

/**
 * Start a source. `opts.fadeSecs` ramps the volume in, `opts.volume`
 * overrides the master volume (alarms have their own). `opts.startTime`
 * resumes a local file at its interrupted position. `source.meta` is what
 * to show on the third line until the stream itself says otherwise - some
 * servers never will.
 */
async function play(source, opts = {}) {
  if (IS_ANDROID && ringing) {
    say("Dismiss or snooze the alarm before changing playback.");
    return;
  }
  const sleepFadeVolume = !IS_ANDROID && sleepFading ? audio.volume : null;
  stopPlayback(true, { skipNative: IS_ANDROID });
  const generation = playGeneration;
  player.source = source;
  if (IS_ANDROID) androidPlaybackStatus = "connecting";
  refreshStationIndicators();
  player.lastProgress = IS_ANDROID ? 0 : Date.now();
  player.retries = 0;
  player.retryProgressSeconds = 0;
  player.streamTitle = false;
  const volume = opts.volume !== undefined ? opts.volume : state.settings.volume ?? 0.8;
  // A second alarm can interrupt this connection before the media URL arrives.
  // Keep the intended volume and position available for its snapshot too.
  player.target = volume;
  if (!IS_ANDROID) {
    // A retry may be the first attempt that reaches the audio element. Set its
    // volume now, so later slider input takes precedence over this request.
    player.pendingFadeSeconds = sleepFadeVolume == null ? opts.fadeSecs || 0 : 0;
    const initialVolume = player.pendingFadeSeconds > 0 ? Math.min(volume, 0.02) : volume;
    audio.volume = sleepFadeVolume == null ? initialVolume : Math.min(sleepFadeVolume, initialVolume);
  }
  player.pendingPosition = source.kind === "folder"
    ? (Number.isFinite(opts.startTime) && opts.startTime > 0 ? opts.startTime : 0)
    : null;

  showNowPlaying(source.title, source.subtitle || "", source.meta || "");
  setOrbArt(null);
  markPlaying(true);

  setStatus("Connecting", "busy");
  let sleepRevision;
  if (IS_ANDROID) {
    try {
      // Silence the previous station during resolution without cancelling its
      // sleep timer. Native playback rejects a request overtaken by expiry.
      const paused = await androidCommand("pause");
      sleepRevision = paused?.sleepTimer?.revision;
      if (paused?.sleepTimer) applySleepSnapshot(paused.sleepTimer);
    } catch (error) {
      if (!superseded(generation)) failure(String(error));
      return;
    }
    if (superseded(generation) || player.source !== source) return;
  }
  const refreshStation = !IS_ANDROID && !!source.hlsUrl && source.hlsUrl !== source.url;
  let url = !refreshStation && source.hls && source.hlsUrl ? source.hlsUrl : source.url;

  let useHls = source.kind === "station" && !!source.hls;
  let initialInfo = null;
  if (source.kind === "station" && (refreshStation || !useHls || /\.(pls|m3u|asx)([?#]|$)/i.test(url))) {
    // A /listen endpoint can serve or redirect to HLS just as a .m3u8 can.
    // Reuse this request's station headers for the first metadata update.
    try {
      const info = IS_ANDROID ? await invoke("probe_stream", { url, wantTitle: false })
        : await prepareDesktopStation(url);
      if (superseded(generation)) {
        closePreparedStation(info);
        return;
      }
      initialInfo = info;
      url = info.url;
      applyStationRoute(source, info);
      useHls = !!info.hls;
      if (info.warning) say(info.warning, "bad");
    } catch (e) {
      if (superseded(generation)) return;
      if (!IS_ANDROID) player.probeError = String(e);
      // A failed informational request need not prevent a relay from playing.
      // Explicit playlists still need resolution before any media load.
      if (refreshStation || /\.(pls|m3u|m3u8|asx)([?#]|$)/i.test(url)) {
        failure(String(e));
        return;
      }
    }
  }

  // Keep the resolved broadcaster address for direct fallback and metadata.
  // The relay uses the submitted address so each connection can follow a
  // fresh playlist or redirect from the original station.
  if (source.kind === "station") player.resolved = url;
  setOrbArt(source);
  if (IS_ANDROID) {
    if (!(await startAndroidPlayback(source, url, useHls, generation, volume, sleepRevision))) return;
    if (source.kind === "station" && !useHls) startMetadata(source, initialInfo);
    return;
  }
  if (useHls) {
    // hls.js sets the element's source itself, to a MediaSource blob.
    if (!(await startHls(source, url, generation, initialInfo?.hlsBase))) return;
    if (superseded(generation)) return;
  } else {
    let playUrl;
    try {
      playUrl = initialInfo?.relayUrl ||
        await playable(source, url, { directFallbackAllowed: player.directFallbackUrl === url });
    } catch (e) {
      if (!superseded(generation) && !givingUp) failure(String(e));
      return;
    }
    if (superseded(generation) || givingUp) {
      closePreparedRelay(initialInfo?.relayUrl);
      return;
    }
    player.relayed = playUrl !== url;
    setAudioSource(playUrl, { relayUrl: player.relayed ? playUrl : null, preparedRelayUrl: initialInfo?.relayUrl });
  }
  // A ringing alarm plays its one file over and over rather than moving on to
  // another; anything else is heard once and then the `ended` handler decides.
  audio.loop = !!source.loop;
  if (player.pendingPosition > 0) {
    // Before metadata arrives this sets the element's default start position,
    // so an interrupted song does not play its opening again while seeking.
    audio.currentTime = player.pendingPosition;
  }
  player.pendingPosition = null;
  if (player.paused || givingUp) return;
  if (!(await playLoadedAudio(generation))) return;

  if (source.kind === "station" && !player.hls && !player.metadataStarted) startMetadata(source, initialInfo);
}

/*
 * The orb wears the artwork of whatever is playing.
 *
 * Browse supplies the candidate logos for a station. Playback can also look
 * up artwork using the submitted or current resolved address and remember
 * whichever picture decodes successfully.
 * A desktop folder track can carry its own embedded picture. Rust extracts it
 * from the already-granted file, then the same decoder prepares it for the orb
 * and system media controls. Android's native player owns content URIs and its
 * media session; the desktop command cannot open those grants.
 *
 * Either way the picture itself is fetched in Rust and handed over as a data
 * URL: the content security policy allows the webview no remote images, and
 * even with one a broadcaster's logo host almost never sends the CORS headers
 * WebGL demands before it will upload a cross-origin image as a texture.
 */

/** Decoded pictures, keyed by station identity and the saved logo address. */
const orbArt = new Map();
/** How many to hold on to: a few hundred kilobytes each, so not many. */
const ORB_ART_CACHE = 8;
const trackArt = new Map();
const STATION_ART_MAX_CHARS = 710000;
const TRACK_ART_MAX_BYTES = 8 * 1024 * 1024;
const TRACK_ART_MAX_CHARS = Math.ceil(TRACK_ART_MAX_BYTES / 3) * 4 + 128;
const orbArtMisses = new Map();
const ORB_ART_RETRY_MS = 15000;
const ORB_ART_MISS_MS = 5 * 60000;
/** What the orb is showing, and which request owns it. */
let orbArtKey = "";
let orbArtSource = null;
let orbArtRequest = 0;
let orbArtTimer = null;
let orbArtRetryAt = null;
let orbArtNativeId = null;

async function decodeArtworkImage(picture, maxChars, subject) {
  // Decode before caching or persisting an address. Magic bytes alone also
  // accept truncated files, and the orb cannot tell the caller they failed.
  if (typeof picture !== "string" || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(picture)
      || picture.length > maxChars) throw new Error(`Invalid ${subject.toLowerCase()} artwork`);
  const image = new Image();
  image.src = picture;
  await image.decode();
  const w = image.naturalWidth, h = image.naturalHeight;
  if (!w || !h || w > 8192 || h > 8192 || w * h > 16777216) throw new Error(`${subject} artwork is too large`);
  return image;
}

function normalizedOrbArt(image) {
  const w = image.naturalWidth, h = image.naturalHeight;
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 256 / Math.max(w, h));
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

async function decodedOrbArt(picture, maxChars = STATION_ART_MAX_CHARS, subject = "Station") {
  return normalizedOrbArt(await decodeArtworkImage(picture, maxChars, subject));
}

function windowsMediaArtwork(image) {
  // Chromium's Windows media controls discard small favicons. Give the
  // system a square image with enough pixels, keeping the whole logo in view.
  const size = 150;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const scale = (size - 16) / Math.max(image.naturalWidth, image.naturalHeight);
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
  return { src: canvas.toDataURL("image/png"), type: "image/png", sizes: `${size}x${size}` };
}

const STATION_ART_CANDIDATES = 8;
const stationLogoArt = new Map();
const thumbnailArt = new Map();
const thumbnailMisses = new Map();
const thumbnailRequests = new Map();
const thumbnailQueue = [];
let thumbnailObserver = null;
let thumbnailActive = 0;
let thumbnailSerial = 0;
const thumbnailSession = newId();
const THUMBNAIL_CACHE = 24;
const THUMBNAIL_CONCURRENT = 4;
const THUMBNAIL_QUEUED = 32;
const THUMBNAIL_RETRY_MS = 15000;
const THUMBNAIL_COOLDOWN_MS = 60000;

function stationArtworkUrls(...groups) {
  const urls = new Set();
  for (const value of groups.flat()) {
    if (typeof value !== "string" || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) continue;
    const url = value.trim();
    if (!/^https?:\/\//i.test(url)) continue;
    try { if (!new URL(url).hostname) continue; }
    catch { continue; }
    urls.add(url);
    if (urls.size === STATION_ART_CANDIDATES) break;
  }
  return [...urls];
}

function stationArtworkLookup(station, resolved = station.resolvedUrl) {
  const urls = stationArtworkUrls(station.logo, station.favicon, station.artworkUrls);
  const url = station.url || "";
  const resolvedUrl = resolved && resolved !== url ? resolved : null;
  return { url, resolvedUrl, urls, key: JSON.stringify([url, resolvedUrl, urls]) };
}

function cacheArt(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function knownStationArtwork(lookup) {
  return thumbnailArt.get(lookup.key) || orbArt.get(lookup.key) || stationLogoArt.get(lookup.urls[0]);
}

async function findStationArtwork(lookup, run, current, recover = true) {
  let retryable = false;
  const excludedUrls = [];
  const decode = async (url, data) => {
    try {
      if (data && current()) {
        const image = await decodeArtworkImage(data, STATION_ART_MAX_CHARS, "Station");
        if (!current()) return null;
        const art = { url, picture: normalizedOrbArt(image) };
        if (IS_WINDOWS_DESKTOP) art.windowsMediaArtwork = windowsMediaArtwork(image);
        cacheArt(stationLogoArt, url, art, THUMBNAIL_CACHE);
        return art;
      }
    } catch { /* A failed decode can still have a matching replacement. */ }
    return null;
  };
  for (const url of lookup.urls) {
    if (!current()) break;
    const cached = stationLogoArt.get(url);
    if (cached) return { art: cached };
    excludedUrls.push(url);
    try {
      const art = await decode(url, await run("station_logo", { url }));
      if (art) return { art };
    } catch (error) { retryable ||= error?.retryable !== false; }
  }
  for (let attempt = 0; recover && lookup.url && attempt < 4 && current(); attempt++) {
    try {
      const found = await run("station_art", {
        url: lookup.url, resolvedUrl: lookup.resolvedUrl, excludedUrls: [...excludedUrls],
      });
      if (!found || excludedUrls.includes(found.url)) break;
      excludedUrls.push(found.url);
      const art = await decode(found.url, found.picture);
      if (art) return { art };
    } catch {
      retryable = true;
      break;
    }
  }
  return { art: null, retryable };
}

function finishThumbnailRequest(request, result) {
  if (thumbnailRequests.get(request.key) !== request) return false;
  thumbnailRequests.delete(request.key);
  if (request.active) thumbnailActive--;
  request.resolve(result);
  return true;
}

function pumpThumbnailQueue() {
  while (thumbnailActive < THUMBNAIL_CONCURRENT && thumbnailQueue.length) {
    const request = thumbnailQueue.shift();
    request.active = true;
    thumbnailActive++;
    const current = () => thumbnailRequests.get(request.key) === request;
    const run = async (command, args) => {
      const thumbnailId = thumbnailSession + (++thumbnailSerial).toString(36);
      request.nativeId = thumbnailId;
      try { return await invoke(command, { ...args, thumbnailId }); }
      finally { request.nativeId = null; }
    };
    findStationArtwork(request.lookup, run, current, request.recover).then(result => {
      if (!current()) return;
      if (result.art) {
        cacheArt(thumbnailArt, request.lookup.key, result.art, THUMBNAIL_CACHE);
        thumbnailMisses.delete(request.key);
      } else {
        result.until = Date.now() + (result.retryable ? THUMBNAIL_RETRY_MS : THUMBNAIL_COOLDOWN_MS);
        cacheArt(thumbnailMisses, request.key, result, THUMBNAIL_CACHE);
      }
      finishThumbnailRequest(request, result);
      pumpThumbnailQueue();
      admitWaitingThumbnails();
    });
  }
}

function fetchStationThumbnail(mark, retry) {
  const thumb = mark._stationThumbnail;
  const { lookup, key, recover } = thumb;
  const cached = knownStationArtwork(lookup);
  if (cached) return Promise.resolve({ art: cached });
  const missing = thumbnailMisses.get(key);
  if (missing?.until > Date.now() && !(retry && missing.retryable)) return Promise.resolve(missing);
  const pending = thumbnailRequests.get(key);
  if (pending) {
    pending.consumers.add(mark);
    return pending.promise;
  }
  if (thumbnailQueue.length >= THUMBNAIL_QUEUED) {
    // A visible row can wait for admission without needing another scroll.
    return new Promise(resolve => { thumb.admission = { retry, resolve }; });
  }
  const request = { key, lookup, recover, consumers: new Set([mark]), active: false, nativeId: null };
  request.promise = new Promise(resolve => { request.resolve = resolve; });
  thumbnailRequests.set(key, request);
  thumbnailQueue.push(request);
  pumpThumbnailQueue();
  return request.promise;
}

function admitWaitingThumbnails() {
  document.querySelectorAll(".station-thumbnail-mark").forEach(mark => {
    const thumb = mark._stationThumbnail;
    const admission = thumb?.admission;
    if (!admission) return;
    if (mark.dataset.thumbnailDisposed === "true" || thumb.hasArtwork()) {
      thumb.admission = null;
      admission.resolve({});
      return;
    }
    if (thumbnailQueue.length >= THUMBNAIL_QUEUED) return;
    thumb.admission = null;
    fetchStationThumbnail(mark, admission.retry).then(admission.resolve);
  });
}

function releaseStationThumbnails(root) {
  root.querySelectorAll(".station-thumbnail-mark").forEach(mark => {
    mark.dataset.thumbnailDisposed = "true";
    const thumb = mark._stationThumbnail;
    if (!thumb) return;
    thumbnailRequests.get(thumb.key)?.consumers.delete(mark);
    if (thumb.admission) thumb.admission.resolve({});
    thumb.admission = null;
    clearTimeout(thumb.retryTimer);
    thumbnailObserver?.unobserve(mark);
  });
  for (const request of thumbnailRequests.values()) {
    if (request.consumers.size) continue;
    if (request.nativeId) invoke("cancel_station_thumbnail", { thumbnailId: request.nativeId }).catch(() => {});
    finishThumbnailRequest(request, {});
  }
  for (let index = thumbnailQueue.length - 1; index >= 0; index--) {
    if (!thumbnailQueue[index].consumers.size) thumbnailQueue.splice(index, 1);
  }
  pumpThumbnailQueue();
  admitWaitingThumbnails();
}

function observeStationThumbnail(mark) {
  if (typeof IntersectionObserver !== "function") { mark._stationThumbnail.setVisible(true); return; }
  thumbnailObserver ||= new IntersectionObserver(entries => {
    for (const entry of entries) entry.target._stationThumbnail?.setVisible(entry.isIntersecting);
  }, { rootMargin: "150px" });
  thumbnailObserver.observe(mark);
}

function stationThumbnail(mark, station, letter, { recoverArtwork = false } = {}) {
  const lookup = stationArtworkLookup(station);
  const { url } = lookup;
  const logo = lookup.urls[0] || "";
  const key = JSON.stringify([lookup.key, recoverArtwork]);
  mark.classList.add("station-thumbnail-mark");
  const fallback = document.createElement("span");
  fallback.className = "station-thumbnail-letter";
  fallback.textContent = letter;
  fallback.hidden = false;
  const image = document.createElement("img");
  image.className = "station-thumbnail";
  image.alt = "";
  image.decoding = "async";
  image.hidden = true;
  image.addEventListener("load", () => {
    image.hidden = false;
    fallback.hidden = true;
  });
  image.addEventListener("error", () => {
    image.hidden = true;
    fallback.hidden = false;
    image.removeAttribute("src");
  });
  mark.append(fallback, image);
  let visible = false;
  let pending = false;
  let retries = 0;
  let attempted = false;
  let retryable = false;
  let cooledDown = false;
  let revisitAt = null;
  const disposed = () => mark.dataset.thumbnailDisposed === "true";
  const canLoad = () => (!IS_WINDOWS_DESKTOP || renderVisible) && !disposed() && !image.src;
  const stopRetry = () => {
    clearTimeout(thumb.retryTimer);
    thumb.retryTimer = null;
  };
  const scheduleRetry = () => {
    if (!retryable || pending || thumb.retryTimer != null || !visible || !canLoad()) return;
    const shortRetry = retries < 2;
    if (!shortRetry && (!IS_WINDOWS_DESKTOP || cooledDown)) return;
    thumb.retryTimer = setTimeout(() => {
      thumb.retryTimer = null;
      if (shortRetry) retries++;
      else cooledDown = true;
      load(shortRetry);
    }, shortRetry ? THUMBNAIL_RETRY_MS * (retries + 1) : THUMBNAIL_COOLDOWN_MS);
  };
  const load = async (retry) => {
    if (pending || !canLoad()) return;
    attempted = pending = true;
    const result = await fetchStationThumbnail(mark, retry);
    pending = false;
    if (disposed() || image.src) return;
    if (result.art) {
      thumb.show(result.art.picture);
      const source = player.source;
      if (source?.kind === "station" && !player.artwork && (source.directoryArtworkKey === lookup.key ||
          (IS_WINDOWS_DESKTOP && stationArtworkLookup(source).key === lookup.key))) {
        ++orbArtRequest;
        cancelOrbArtworkFetch();
        rememberPlayingArtwork(source, result.art, stationArtworkLookup(source, player.resolved));
      }
    } else {
      retryable = result.retryable;
      revisitAt = result.until ?? null;
      scheduleRetry();
    }
  };
  const visit = (entering) => {
    if (!attempted) load(false);
    else if (IS_WINDOWS_DESKTOP && entering && revisitAt != null && Date.now() >= revisitAt) {
      retries = 0;
      cooledDown = false;
      load(false);
    } else scheduleRetry();
  };
  const thumb = mark._stationThumbnail = {
    url, logo, key, lookup, recover: recoverArtwork, retryTimer: null,
    show(picture) {
      if (!picture || disposed()) return;
      image.src = picture;
      stopRetry();
      thumbnailObserver?.unobserve(mark);
    },
    hasArtwork: () => !!image.src,
    needsArtwork: () => recoverArtwork && !image.src,
    setVisible(on) {
      const entering = on && !visible;
      visible = on;
      if (on) visit(entering);
      else stopRetry();
    },
    setWindowVisible(on) {
      if (!on) stopRetry();
      else if (visible) visit(true);
    },
  };
  const current = player.source?.kind === "station" && sameStream(player.source.url, url)
    && (!logo || logo === (player.source.logo || "")) ? player.artwork : null;
  const cached = current || knownStationArtwork(lookup)?.picture;
  if (cached) thumb.show(cached);
  else if (logo || (recoverArtwork && url)) observeStationThumbnail(mark);
}

function refreshPlayingStationThumbnails(source, picture) {
  if (!picture || source?.kind !== "station") return;
  document.querySelectorAll(".station-thumbnail-mark").forEach(mark => {
    const thumb = mark._stationThumbnail;
    if (thumb && sameStream(thumb.url, source.url)
      // A fallback may fill an empty result without replacing a visible logo.
      && (thumb.needsArtwork() || !thumb.logo || thumb.logo === (source.logo || ""))) thumb.show(picture);
  });
}

function syncAndroidArtwork(source) {
  if (!IS_ANDROID || player.source !== source || source?.kind !== "station"
      || player.nativeGeneration === null) return;
  androidCommand("update_artwork", {
    generation: player.nativeGeneration,
    sourceUrl: player.nativeSourceUrl || source.url,
    artworkDataUrl: player.artwork,
  }).catch(() => {});
}

function showOrbArt(source, picture, systemArtwork = null) {
  if (source && player.source !== source) return;
  player.artwork = picture;
  player.windowsMediaArtwork = systemArtwork;
  window.aerowaveOrbArt = picture;
  if (window.aerowaveOrb?.ok) window.aerowaveOrb.setImage(picture);
  publishLinuxMediaArtwork(source, picture);
  updateMediaMetadata();
  if (IS_ANDROID) renderAndroidMiniPlayer();
  refreshPlayingStationThumbnails(source, picture);
  if (source && picture) syncAndroidArtwork(source);
}

function saveStationArtwork(saved, url) {
  const expectedLogo = saved.logo;
  const expectedUrl = saved.url;
  return saveStations({ patch: {
    id: saved.id,
    when: station => station?.url === expectedUrl && station.logo === expectedLogo,
    changes: { logo: url },
  } });
}

function rememberPlayingArtwork(source, art, lookup) {
  clearTimeout(orbArtTimer);
  orbArtTimer = null;
  orbArtRetryAt = null;
  cacheArt(orbArt, lookup.key, art, ORB_ART_CACHE);
  orbArtMisses.delete(lookup.key);
  if (source.directoryArtworkKey) cacheArt(thumbnailArt, source.directoryArtworkKey, art, THUMBNAIL_CACHE);
  const previousLogo = source.logo || "";
  source.logo = art.url;
  const saved = stationById(source.stationId) || state.stations.find(station => station.url === source.url);
  if (saved?.url === source.url && saved.logo !== art.url && (!saved.logo || saved.logo === previousLogo)) {
    saveStationArtwork(saved, art.url);
  }
  if (!setupRestorePending && !configLoadError && source.recentEntryId) {
    const history = recentStations();
    const recent = history.find(item => item.id === source.recentEntryId && item.url === source.url);
    if (recent && recent.logo !== art.url) {
      state.settings.recentStations = history.map(item => item === recent ? { ...item, logo: art.url } : item);
      saveSettings(null, "recentStations");
      renderStations();
    }
  }
  showOrbArt(source, art.picture, art.windowsMediaArtwork);
}

function cancelOrbArtworkFetch() {
  const thumbnailId = orbArtNativeId;
  orbArtNativeId = null;
  if (thumbnailId) invoke("cancel_station_thumbnail", { thumbnailId }).catch(() => {});
}

async function invokeOrbArtwork(command, args) {
  const thumbnailId = "playback" + thumbnailSession + (++thumbnailSerial).toString(36);
  orbArtNativeId = thumbnailId;
  try { return await invoke(command, { ...args, thumbnailId }); }
  finally { if (orbArtNativeId === thumbnailId) orbArtNativeId = null; }
}

async function setOrbArt(source, retry = 0) {
  const station = source && source.kind === "station" ? source : null;
  const track = source && source.kind === "folder" && typeof source.path === "string" && source.path ? source : null;
  const trackPath = track?.path;
  if (station && source === orbArtSource && player.artwork) return;
  const resolved = station && player.resolved !== station.url ? player.resolved : null;
  const lookup = station ? stationArtworkLookup(station, resolved || station.resolvedUrl) : null;
  const key = lookup?.key || (track ? JSON.stringify(["folder", trackPath]) : "");
  const revisit = IS_WINDOWS_DESKTOP && orbArtRetryAt != null && Date.now() >= orbArtRetryAt;
  if (key && key === orbArtKey && source === orbArtSource && !retry && !revisit) return;
  clearTimeout(orbArtTimer);
  orbArtTimer = null;
  orbArtRetryAt = null;
  cancelOrbArtworkFetch();
  orbArtKey = key;
  orbArtSource = source;
  const mine = ++orbArtRequest;
  const current = () => mine === orbArtRequest && player.source === source
    && (station ? station.url === lookup.url : track ? track.path === trackPath : !source);
  if (!key) {
    showOrbArt(null, null);
    return;
  }
  if (track) {
    // Never leave the previous track's cover visible while extraction or image
    // decoding is in flight, or when this file has no usable embedded picture.
    showOrbArt(source, null);
    if (trackArt.has(key)) {
      showOrbArt(source, trackArt.get(key));
      return;
    }
    if (IS_ANDROID) return;
    try {
      const data = await invoke("track_artwork", { path: trackPath });
      if (!current() || !data) return;
      for (const candidate of Array.isArray(data) ? data : [data]) {
        if (!current()) return;
        let picture;
        try {
          const image = await decodeArtworkImage(candidate, TRACK_ART_MAX_CHARS, "Track");
          if (!current()) return;
          picture = normalizedOrbArt(image);
        } catch {
          continue;
        }
        trackArt.set(key, picture);
        while (trackArt.size > ORB_ART_CACHE) trackArt.delete(trackArt.keys().next().value);
        showOrbArt(source, picture);
        break;
      }
    } catch {
      // Missing and corrupt embedded pictures both leave the freshly cleared orb.
    }
    return;
  }
  const known = knownStationArtwork(lookup) || thumbnailArt.get(station.directoryArtworkKey);
  if (known) {
    rememberPlayingArtwork(source, known, lookup);
    return;
  }
  showOrbArt(source, null);
  const miss = orbArtMisses.get(key);
  if (miss > Date.now()) {
    orbArtRetryAt = miss;
    return;
  }
  const run = IS_WINDOWS_DESKTOP ? invokeOrbArtwork : invoke;
  const { art, retryable } = await findStationArtwork(lookup, run, current);
  if (!current()) return;
  if (!art) {
    if (retryable && retry < 2) {
      orbArtTimer = setTimeout(() => { if (current()) setOrbArt(source, retry + 1); }, ORB_ART_RETRY_MS * (retry + 1));
    } else if (!retryable) {
      orbArtRetryAt = Date.now() + ORB_ART_MISS_MS;
      cacheArt(orbArtMisses, key, orbArtRetryAt, 64);
    } else if (IS_WINDOWS_DESKTOP) {
      orbArtRetryAt = Date.now() + ORB_ART_RETRY_MS;
    }
    return;
  }
  rememberPlayingArtwork(source, art, lookup);
}

function revisitPlayingArtwork() {
  if (player.source?.kind === "station" && !player.paused && !givingUp && orbArtRetryAt != null && Date.now() >= orbArtRetryAt) {
    setOrbArt(player.source);
  }
}

if (IS_WINDOWS_DESKTOP) {
  onArtworkVisibilityChange = (visible) => {
    if (visible) revisitPlayingArtwork();
    document.querySelectorAll(".station-thumbnail-mark").forEach(mark => {
      mark._stationThumbnail?.setWindowVisible(visible);
    });
  };
}

function stopMetadata() {
  clearInterval(player.metaTimer);
  player.metaTimer = null;
  player.metadataPoll = null;
}

function showStationDetails(source, info) {
  const bits = [];
  if (info.bitrate) bits.push(info.bitrate + " kbps");
  if (info.genre) bits.push(info.genre);
  if (info.name && info.name !== source.title) bits.push(info.name);
  if (bits.length) $("#np-meta").textContent = bits.join("  ·  ");
}

function clearStationMetadata() {
  stopMetadata();
  if (mediaLoad) mediaLoad.relayTitles = [];
  player.metadataStarted = false;
  player.streamTitle = false;
  setTrackTitle("");
  $("#np-meta").textContent = "";
}

function startMetadata(source, initialInfo = null) {
  stopMetadata();
  if (initialInfo) showStationDetails(source, initialInfo);
  if (state.settings.showMetadata === false) return;
  player.metadataStarted = true;
  // Plenty of stations send no ICY titles at all. Polling one of those opens a
  // connection a minute, for ever, to learn nothing - so give up after three.
  let titleless = 0;
  const generation = playGeneration;
  const load = mediaLoad;
  const mount = player.resolved || source.url;
  const current = () => player.metadataPoll === poll && !player.hls &&
    !superseded(generation) && player.source === source && mediaLoad === load &&
    !load?.failed && !player.paused;
  const poll = async (initial = null) => {
    if (!current()) return;
    let info;
    try {
      info = initial || await invoke("probe_stream", {
        url: mount,
        wantTitle: true,
        skipResolve: player.probed,
      });
    } catch {
      // A rejected probe still used a connection without finding a title.
    }
    if (!current()) return;
    if (typeof info?.title === "string") {
      titleless = 0;
      // Unless the stream has already said, on the connection that is
      // actually playing. This poll was in flight before that arrived.
      if (!player.streamTitle) setTrackTitle(info.title);
    } else if (!initial && ++titleless >= 3) {
      stopMetadata();
      return;
    }
    if (!info) return;
    if (load?.connectionId == null && !load?.preparedRelayUrl) showStationDetails(source, info);
  };
  player.metadataPoll = poll;
  poll(initialInfo);
  // The first poll is the one that matters: it fills in bitrate, genre and
  // the station's own name, none of which change. Titles come from the relay
  // now - off the connection that is playing, so they arrive with the song -
  // and the first one cancels this. The interval is what is left for a
  // station the relay is not carrying, and it is a whole connection to the
  // broadcaster each time, so once a minute.
  player.metaTimer = player.streamTitle ? null : setInterval(poll, 60000);
}

function startRecoveredMetadata(source, generation, info = null) {
  if (superseded(generation) || player.source !== source || player.paused || givingUp ||
      player.hls || source.kind !== "station" || player.metadataStarted) return;
  startMetadata(source, info);
}

function onRelaySource(payload) {
  const source = player.source;
  const load = mediaLoad;
  if (IS_ANDROID || !source || !load || load.failed || player.paused ||
      !payload?.relayUrl || payload.relayUrl !== load.relayUrl ||
      payload.connectionId < (load.connectionId ?? 0)) return;
  if (payload.connectionId !== load.connectionId || player.resolved !== payload.url) {
    // The broadcaster's clock restarts on its new socket. A browser can
    // append that socket to the old media timeline or start the element over.
    if (load.connectionId != null) {
      const ranges = audio.buffered;
      const reset = audio.currentTime + 0.25 < (load.relayMediaTime ?? audio.currentTime);
      load.relayTimeBase = reset ? 0 : (ranges?.length ? ranges.end(ranges.length - 1) : audio.currentTime);
    }
    load.relayMediaTime = audio.currentTime;
    load.relayRateSample = null;
    load.relayByteRate = null;
    if (load.connectionId != null || (player.resolved && player.resolved !== payload.url)) {
      clearStationMetadata();
    }
    load.connectionId = payload.connectionId;
    player.resolved = payload.url;
    setOrbArt(source);
    player.candidateUrl = payload.candidateUrl || payload.url;
    player.hasAlternates = payload.hasAlternates === true;
    // A reopened token can resolve to a different mount. It has no separate
    // authorization to leave the relay and play from the upstream directly.
    if (player.directFallbackUrl !== payload.url) player.directFallbackUrl = null;
  }
  if (!player.metadataStarted) startMetadata(source, payload);
  else showStationDetails(source, payload);
}

function updateRelayByteRate(load, now) {
  const bytes = audio.webkitAudioDecodedByteCount;
  if (!Number.isFinite(bytes) || bytes <= 0 || audio.seeking || now <= (load.relayTimeBase || 0)) return;
  const sample = load.relayRateSample;
  if (!sample || bytes < sample.bytes || now < sample.time) {
    load.relayRateSample = { time: now, bytes };
    load.relayByteRate = null;
    return;
  }
  const elapsed = now - sample.time;
  if (elapsed < 2) return;
  // The decoder can race ahead during startup. Measure byte progress over
  // advancing playback time, with a plausible range for internet radio.
  const rate = (bytes - sample.bytes) / elapsed;
  const plausible = rate >= 1000 && rate <= 192000;
  if (plausible && rate >= sample.rate / 2 && rate <= sample.rate * 2) load.relayByteRate = (rate + sample.rate) / 2;
  load.relayRateSample = { time: now, bytes, rate: plausible ? rate : null };
}

function showDueRelayTitles(load) {
  if (!load || !player.relayed || player.paused || load.failed) return;
  const now = audio.currentTime;
  if (load.relayTimeBase && now + 0.25 < load.relayMediaTime) {
    load.relayTimeBase = 0;
    load.relayMediaTime = now;
    load.relayRateSample = null;
    load.relayByteRate = null;
  }
  load.relayMediaTime = Math.max(now, load.relayMediaTime ?? now);
  if (load.relayRateSample || load.relayTitles.some(cue => cue.seconds == null)) updateRelayByteRate(load, now);
  // 128 kbps is a provisional clock when neither frame timing nor the
  // station's advertised bitrate is available.
  const bytesPerSecond = load.relayByteRate || 16000;
  const timeBase = load.relayTimeBase || 0;
  for (let index = load.relayTitles.length - 1; index >= 0; index--) {
    const cue = load.relayTitles[index];
    if (now < timeBase + (cue.seconds ?? cue.bytes / bytesPerSecond)) continue;
    load.relayTitles.splice(0, index + 1);
    setTrackTitle(cue.title);
    break;
  }
}

function onStreamTitle(payload) {
  if (!payload || typeof payload.title !== "string") return;
  const source = player.source;
  if (!source || source.kind !== "station") return;
  // A relay socket can send one last title after switching to direct audio.
  if (!player.relayed || player.hls) return;
  // A relay connection outlives by a moment the station that opened it, so a
  // title from the one we are no longer listening to is not ours.
  if (IS_ANDROID) {
    const mine = String(player.nativeSourceUrl || "").trim();
    if (!mine || mine !== String(payload.url || "").trim()) return;
  } else {
    const load = mediaLoad;
    if (!load || load.failed || player.paused || !payload.relayUrl || payload.relayUrl !== load.relayUrl ||
        (load.connectionId != null && payload.connectionId !== load.connectionId)) return;
  }

  player.streamTitle = true;
  if (!IS_ANDROID && payload.position && Number.isSafeInteger(payload.position.bytes)) {
    const load = mediaLoad;
    const seconds = payload.position.seconds;
    const cue = {
      title: payload.title,
      seconds: Number.isFinite(seconds) ? seconds : null,
      bytes: payload.position.bytes,
    };
    // Keep the imminent changes and the latest eventual state if a server
    // sends an excessive number of title changes ahead of the audio.
    if (load.relayTitles.length >= 256) load.relayTitles.pop();
    load.relayTitles.push(cue);
    showDueRelayTitles(load);
  } else {
    setTrackTitle(payload.title);
  }
  // The stream is saying this for itself now. The poll opened a whole
  // connection a minute to ask the same question, and has nothing left to
  // add: the third line it fills is bitrate and genre, which do not change.
  if (player.metaTimer) {
    clearInterval(player.metaTimer);
    player.metaTimer = null;
  }
}

/**
 * Something went wrong mid-stream. Reconnect, or give up loudly.
 * `opts.fatal` means the source is unusable and retrying cannot help.
 */
function failure(detail, opts = {}) {
  const source = player.source;
  if (!source || player.paused) return;

  // Already receding: what failed was on its way to silence anyway, and a
  // fallback would only come in at full volume over the fade.
  if (givingUp) {
    endGiveUp();
    return;
  }

  if (ringing && ringing.alarmId) {
    // An alarm must make a noise. Reach for the backup folder and say why.
    if (source.folder === BACKUP) {
      // Even the backup track failed - try a couple more before giving up.
      if (player.backupAttempts++ < 3) {
        playBackupTrack("that backup track failed - trying another", { volume: ringing.volume });
      } else {
        goSilent("the backup folder will not play (" + detail + ")");
      }
      return;
    }
    say("alarm source failed - using the backup folder", "bad");
    $("#ring-note").textContent = "Source failed (" + detail + ") - playing the backup folder.";
    player.backupAttempts = 0;
    playBackupTrack("after " + detail, { volume: ringing.volume });
    return;
  }

  if (source.kind === "folder") {
    if (source.folder === BACKUP || !source.folder) {
      setStatus("Could not play track", "error");
      say("could not play that file: " + detail, "bad");
      stopPlayback();
      return;
    }
    // A file from the shuffle folder would not play; move on to another one.
    setStatus("Skipping", "busy");
    playRandomFromFolder(source.folder, { volume: player.target, silentErrors: true });
    return;
  }

  // The native snapshot deliberately exposes the broadcaster identity rather
  // than its decoder details. Resolve a restored source again on its first
  // failure so an extensionless HLS station cannot be retried through a relay.
  if (IS_ANDROID && source.nativeRestored) {
    source.nativeRestored = false;
    setStatus("Reconnecting", "busy");
    clearTimeout(player.retryTimer);
    player.retryTimer = setTimeout(() => {
      if (player.source === source && !player.paused) play(source, { volume: player.target });
    }, 1500);
    return;
  }

  const prepared = !!(mediaLoad?.preparedRelayUrl || mediaLoad?.preparedHls);
  if (!IS_ANDROID && player.hasAlternates && player.candidateUrl) {
    player.failedRoutes.add(player.candidateUrl);
  }
  player.retries += 1;
  player.retryProgressSeconds = 0;
  if ((opts.fatal && (IS_ANDROID || !player.hasAlternates)) || player.retries > 4) {
    if (IS_ANDROID && !state.settings.backupFolder) {
      stopPlayback(true);
      setOrbArt(null);
      setStatus("Stream unavailable", "error");
      showTrackText("This station is not playing. Try another one.");
      say(source.title + " is unavailable: " + detail, "bad");
      return;
    }
    // The station is not coming back. Fall through to the backup folder.
    say("stream unavailable - falling back to the backup folder", "bad");
    const reason = !IS_ANDROID && player.probeError ? player.probeError : detail;
    playBackupTrack(source.title + " is unavailable (" + reason + ")", { volume: player.target });
    return;
  }
  const wait = 1500 * player.retries;
  setStatus("Reconnecting " + player.retries + "/4", "busy");
  clearTimeout(player.retryTimer);
  player.retryTimer = setTimeout(async () => {
    // Snapshot before the await, not after: taken afterwards this could only
    // ever equal itself, so it guarded nothing.
    const generation = playGeneration;
    const current = () => !superseded(generation) && player.source === source && !player.paused && !givingUp;
    if (!current()) return;
    let freshInfo = null;
    // Reuse a successful resolution for the first retry. If the initial
    // probe failed, retry it before loading so a recovered HLS station can
    // reach its decoder. Later retries look for a fresh server or token.
    if (player.retries >= 2 || (!IS_ANDROID &&
        (prepared || player.hasAlternates || (!player.probed && (!source.hls || !player.resolved))))) {
      if (!IS_ANDROID) player.directFallbackUrl = null;
      try {
        const info = IS_ANDROID ? await invoke("probe_stream", { url: source.url, wantTitle: false })
          : await prepareDesktopStation(source.url, { skipUrls: [...player.failedRoutes] });
        // A stop during the probe must not write a resolved URL back into a
        // session that has already been torn down.
        if (!current()) {
          closePreparedStation(info);
          return;
        }
        player.probeError = null;
        if (player.resolved !== info.url) player.triedDirect = false;
        applyStationRoute(source, info);
        freshInfo = info;
      } catch (error) {
        if (!current()) return;
        if (!IS_ANDROID) player.probeError = String(error);
        // Still give the previous route a chance to recover.
        if (!IS_ANDROID && !player.resolved && source.hlsUrl) {
          failure(String(error));
          return;
        }
      }
    }
    if (!current()) return;
    const upstream = player.resolved || source.url;
    // `source.hls`, not `player.hls`: resolving again can find a station that
    // has stopped being HLS, and the decoder still attached would say it was.
    if (IS_ANDROID) {
      const useHls = !!source.hls;
      if (await startAndroidPlayback(source, upstream, useHls, generation, player.target)) {
        if (!useHls) startMetadata(source);
      }
      return;
    }
    // Start the HLS player over rather than assigning a source: the element
    // plays a MediaSource, and pointing it at the .m3u8 would give it a
    // playlist it cannot read. For the same reason a station that is no longer
    // HLS has to be taken off hls.js before the element gets its URL.
    stopHls();
    clearStationMetadata();
    if (source.hls) {
      if (!(await startHls(source, upstream, generation, freshInfo?.hlsBase))) return;
    } else {
      const directAllowed = player.directFallbackUrl === upstream;
      let playUrl;
      try {
        if (player.triedDirect && directAllowed) {
          closePreparedRelay(freshInfo?.relayUrl);
          freshInfo = null;
          playUrl = upstream;
        } else {
          playUrl = freshInfo?.relayUrl || await playable(source, upstream, { directFallbackAllowed: directAllowed });
        }
      } catch (error) {
        if (!superseded(generation) && player.source === source && !player.paused && !givingUp) {
          failure(String(error));
        }
        return;
      }
      if (!current()) {
        closePreparedRelay(freshInfo?.relayUrl);
        return;
      }
      player.relayed = playUrl !== upstream;
      setAudioSource(playUrl, { relayUrl: player.relayed ? playUrl : null, preparedRelayUrl: freshInfo?.relayUrl });
    }
    if (superseded(generation) || player.source !== source || player.paused || givingUp) return;
    playLoadedAudio(generation).then(playing => {
      if (playing) startRecoveredMetadata(source, generation, freshInfo);
    });
  }, wait);
}

/**
 * The relay could not serve this one. Try the station the old way, once.
 *
 * Relaying fixes more stations than it breaks, but it is one more thing
 * between the player and the broadcaster: if the loopback listener has gone,
 * or an ordinary stream works only with the media element's request, that
 * direct connection is worth trying. HLS must still go through hls.js.
 */
function fallBackToDirect(source, generation) {
  if (superseded(generation) || player.source !== source || player.paused || givingUp) return;
  const upstream = player.resolved || source.url;
  if (player.directFallbackUrl !== upstream) return;
  const resumePolling = player.relayed && (player.streamTitle || player.metaTimer != null);
  player.triedDirect = true;
  player.relayed = false;
  if (resumePolling) {
    // An active poll belongs to the outgoing load. Keep an exhausted
    // titleless poll exhausted, but give its active replacement a fresh mount.
    stopMetadata();
    player.streamTitle = false;
    player.metadataStarted = false;
  }
  setTrackTitle("");
  setStatus("Trying another connection", "busy");
  setAudioSource(upstream);
  playLoadedAudio(generation).then(playing => {
    if (playing) startRecoveredMetadata(source, generation);
  });
}

/**
 * Set while the app is pointing the element at a new URL. Assigning `src` to
 * an element that was not paused makes it fire `pause` on the way past - the
 * reconnect path does exactly that - and that pause is the app's own doing,
 * not the audio being taken away. Cleared once sound is actually coming out
 * again, so a genuine outside pause after that is still caught.
 */
let switchingSource = false;
function beginMediaLoad() {
  clearMediaProgressWatchdog();
  closePreparedRelay(mediaLoad?.preparedRelayUrl);
  switchingSource = true;
  lastMediaTime = 0;
  mediaLoad = { failed: false, playRequest: null, progressWatchdog: null, progressedAt: 0, relayTitles: [] };
  return mediaLoad;
}

function clearMediaProgressWatchdog() {
  if (!mediaLoad) return;
  clearInterval(mediaLoad.progressWatchdog);
  mediaLoad.progressWatchdog = null;
}

function setAudioSource(url, { relayUrl = null, preparedRelayUrl = null } = {}) {
  const load = beginMediaLoad();
  load.relayUrl = relayUrl;
  load.preparedRelayUrl = preparedRelayUrl;
  audio.src = url;
}

async function playLoadedAudio(generation) {
  const load = mediaLoad;
  if (!load || load.failed) return false;
  if (sleepFading) {
    if (!sleepSnapshot.timer || sleepSnapshot.timer.executeAtMs != null || sleepTimeLeft(sleepSnapshot.timer) <= 0) {
      stopPlayback();
      return false;
    }
    if (!player.fadeTimer) {
      // A change of source cleared the fade. Start from the retained volume
      // and cover only the time remaining when the new route can play.
      sleepFading = false;
      renderSleepTimer();
    }
  }
  const request = Symbol();
  load.playRequest = request;
  const current = () => load === mediaLoad && load.playRequest === request && !load.failed &&
    !superseded(generation) && !player.paused && !givingUp;
  if (player.source?.kind === "station" && !ringing) {
    clearMediaProgressWatchdog();
    load.progressedAt = performance.now();
    load.progressWatchdog = setInterval(() => {
      if (!current() || performance.now() - load.progressedAt < STATION_PROGRESS_TIMEOUT_MS) return;
      // An old load can still be waiting on play(). Disconnect it before
      // retrying so a late buffer cannot start playing during the backoff.
      failMediaLoad(load, "the stream stopped delivering playable audio", false, { disconnect: true });
    }, 1000);
  }
  try {
    await audio.play();
    if (!current()) return false;
    player.probeError = null;
    if (player.pendingFadeSeconds > 0 && !sleepFading) {
      fadeTo(player.target, player.pendingFadeSeconds);
    }
    player.pendingFadeSeconds = 0;
    return true;
  } catch (error) {
    if (current() && !isAbort(error)) {
      const unsupported = audio.error?.code === 4 || error?.name === "NotSupportedError";
      failMediaLoad(load, String(error?.message || error), unsupported);
    }
    return false;
  }
}

function failMediaLoad(load, detail, unsupported = false, { disconnect = false } = {}) {
  const source = player.source;
  if (!load || load !== mediaLoad || load.failed || !source || player.paused) return;
  // Browsers can report the same load failure through both the element's
  // error event and its pending play promise. Either channel owns it once.
  load.failed = true;
  clearMediaProgressWatchdog();
  const stationRelay = source.kind === "station" && player.relayed && !player.hls;
  if (disconnect) {
    switchingSource = true;
    stopHls();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  if (unsupported && stationRelay && !player.triedDirect &&
      player.directFallbackUrl === (player.resolved || source.url) && !givingUp) {
    fallBackToDirect(source, playGeneration);
    return;
  }
  if (source.kind === "station") clearStationMetadata();
  failure(detail, { fatal: unsupported && !stationRelay && !player.hls });
}

audio.addEventListener("playing", () => {
  switchingSource = false;
  if (!player.source) return;
  setStatus(player.source.kind === "folder" ? "Playing your music" : "Live radio", "on");
});
// Media events also arrive during seeks, stalls and device recovery. Only a
// ready, playing element whose playhead advances can reassure the watchdog.
// This checks decoding progress; it cannot establish that speakers are audible.
audio.addEventListener("timeupdate", () => {
  if (!player.source || mediaLoad?.failed) return;
  const now = audio.currentTime;
  if (!audio.paused && !audio.seeking && audio.readyState >= 3 && now > lastMediaTime) {
    const progressedAt = Date.now();
    player.lastProgress = progressedAt;
    if (mediaLoad && !mediaLoad.failed) mediaLoad.progressedAt = performance.now();
    // A connection can briefly enter `playing` and then drop. Give a
    // reconnect its full budget until it has delivered sustained audio.
    if (player.source.kind === "station" && player.retries > 0) {
      // A large seek or HLS timeline jump is not sustained playback.
      player.retryProgressSeconds += Math.min(now - lastMediaTime, 1);
      if (player.retryProgressSeconds >= 15) {
        player.retries = 0;
        player.retryProgressSeconds = 0;
        player.failedRoutes.clear();
      }
    }
    rememberPlayedStation();
  }
  // Keep the baseline through seeks and loop wraps so the next real movement
  // counts from the new position, instead of waiting to pass the old one.
  lastMediaTime = now;

  showDueRelayTitles(mediaLoad);
  if (!hlsTitles.length) return;
  let due = null;
  while (hlsTitles.length && hlsTitles[0].at <= now + 0.25) due = hlsTitles.shift().title;
  if (due !== null) setTrackTitle(due);
});
// Something outside the app paused the element - a media key this build did
// not claim, or the system taking the audio away. `stopPlayback` drops the
// source before it pauses, so it never lands here itself, and anything that
// does means the sound has gone: stop properly rather than leave the face
// saying ON AIR with the orb still spinning over silence.
audio.addEventListener("pause", () => {
  if (switchingSource || player.paused || !player.source) return;
  // A track reaching its end is not the sound going away. Ending pauses the
  // element on the way past - the spec sets `paused`, fires `pause`, and only
  // then fires `ended` - so tearing playback down here would drop the source
  // before the `ended` handler ran, and a shuffle folder would play exactly
  // one file. That the element already reports `ended` is what tells the two
  // apart; a genuine interruption arrives mid-track, with `ended` false.
  if (audio.ended) return;
  stopPlayback();
});
audio.addEventListener("waiting", () => player.source && setStatus("Buffering", "busy"));
audio.addEventListener("stalled", () => player.source && setStatus("Waiting for audio", "busy"));
audio.addEventListener("error", () => {
  const err = audio.error;
  if (!err) return;
  console.error(
    "aerowave media error:",
    "code=" + (err ? err.code : "?"),
    "net=" + audio.networkState,
    "src=" + (displayStationUrl(audio.currentSrc) || "(empty)")
  );
  // MEDIA_ERR_SRC_NOT_SUPPORTED. Not only "bad codec": the element reports
  // it for an error page and for a refused connection too. Public stations
  // can still reconnect and resolve a fresh destination through the relay.
  failMediaLoad(mediaLoad, err.code === 4
    ? "the player could not load or decode this stream" : "media error " + err.code, err.code === 4);
});
audio.addEventListener("ended", () => {
  if (!player.source) return;
  // Mid fade-out: the next track would only bring the alarm back up again.
  if (givingUp) {
    endGiveUp();
    return;
  }
  if (player.source.kind === "folder") {
    // Local file finished: keep going with another random track.
    if (player.source.folder === BACKUP) {
      playBackupTrack("next track from the backup folder", { volume: player.target });
    } else if (player.source.folder) {
      playRandomFromFolder(player.source.folder, { volume: player.target, silentErrors: true });
    } else {
      stopPlayback();
    }
  } else {
    failMediaLoad(mediaLoad, "stream ended");
  }
});

// --------------------------------------------------------- radio actions ---

function stationById(id) {
  return state.stations.find((s) => s.id === id) || null;
}

function playStation(station, opts) {
  if (!station || setupRestorePending) return;
  play(
    {
      kind: "station",
      url: station.url,
      title: station.name,
      subtitle: state.settings.showMetadata === false ? displayStationUrl(station.url) : "…",
      logo: station.logo,
      artworkUrls: station.artworkUrls,
      tag: station.tag,
      stationId: station.id,
      directoryStreamId: station.directoryStreamId,
      ...(IS_WINDOWS_DESKTOP ? { directoryUuids: directoryUuidsOf(station) } : {}),
      hls: !!station.hls,
    },
    opts
  );
  state.settings.lastStation = station.id;
  saveSettings(null, "lastStation");
  renderStations();
  refreshBrowseIndicators();
}

/**
 * Folder tracks already played, newest last, so prev can walk back through a
 * shuffle instead of rolling the dice again.
 */
let folderHistory = [];
let folderPickRequest = 0;

/**
 * Remember the track being left so prev has somewhere to go back to. A
 * different folder is a different shuffle: what came before it is not part
 * of this one.
 */
function rememberLeavingTrack(folder) {
  const leaving = player.source;
  if (leaving && leaving.kind === "folder" && leaving.folder === folder) {
    folderHistory.push(leaving);
    // A shuffle can run all night; only the recent past is worth keeping.
    if (folderHistory.length > 50) folderHistory.shift();
  } else {
    folderHistory = [];
  }
}

async function playRandomFromFolder(folder, opts = {}) {
  if (!folder) {
    say("choose a folder first", "bad");
    return false;
  }
  const request = ++folderPickRequest;
  const generation = playGeneration;
  const stale = () => request !== folderPickRequest || superseded(generation) || givingUp;
  try {
    const pick = await folderCommand("random_track", { path: folder });
    if (stale()) return;
    rememberLeavingTrack(folder);
    play(
      {
        kind: "folder",
        url: trackUrl(pick.path),
        path: pick.path,
        title: pick.name.replace(/\.[^.]+$/, ""),
        subtitle: `${pick.total} track${pick.total === 1 ? "" : "s"} in the folder`,
        folder,
      },
      opts
    );
    return true;
  } catch (e) {
    if (stale()) return;
    if (!opts.silentErrors) say(String(e), "bad");
    stopPlayback();
    return false;
  }
}

/**
 * Pause, as opposed to stop.
 *
 * The difference is not cosmetic: stopping takes the source off the element,
 * which ends the media session Chromium keeps, and a session that has ended
 * cannot be reached by the play key. Pausing leaves the source where it is,
 * so the session stays alive in a paused state and the next press of the key
 * comes back here. A pause key that could only ever stop is just a second
 * stop key.
 */
function pausePlayback() {
  if (!player.source || player.paused) return;
  // Not a ringing alarm. Its watchdog reads the same progress timestamp a
  // pause freezes, so a paused ring would be read as a stream that had died
  // and answered with the backup folder - and an alarm you can silence with a
  // stray keypress is not an alarm. Dismissing one stays a deliberate press.
  if (ringing) return;
  // Set before the element is touched: the `pause` listener below reads it to
  // tell this apart from the audio being taken away by something else.
  player.paused = true;
  clearTimeout(player.retryTimer);
  player.retryTimer = null;
  if (player.source.kind === "station") {
    // Resuming radio rebuilds its live connection. Retire any recovery already
    // waiting on IPC or play(), so even its late failure cannot restart audio.
    playGeneration += 1;
    clearMediaProgressWatchdog();
    stopMetadata();
  }
  if (IS_ANDROID) androidPlaybackStatus = "paused";
  if (IS_ANDROID) {
    const generation = player.nativeGeneration;
    const transport = { generation, action: "pause" };
    androidTransportPending = transport;
    invalidateAndroidStateRequests();
    let reconcile = false;
    androidCommand("pause").then((nativeState) => {
      if (androidTransportPending === transport && player.nativeGeneration === generation) {
        applyAndroidPlaybackState(nativeState);
      }
    }).catch((error) => {
      if (androidTransportPending === transport && player.nativeGeneration === generation) {
        player.paused = false;
        androidPlaybackStatus = "playing";
        markPlaying(true);
        setStatus("Playing", "on");
        say("Could not pause: " + String(error), "bad");
        reconcile = true;
      }
    }).finally(() => {
      if (androidTransportPending === transport) {
        androidTransportPending = null;
        renderAndroidMiniPlayer();
        if (reconcile) refreshAndroidPlayback({ allowHidden: true });
      }
    });
  } else {
    audio.pause();
  }
  markPlaying(false);
  if (!IS_ANDROID && "mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
  setStatus("Paused", "");
}

/**
 * A file carries on from where it stopped. A station does not: the seconds
 * spent paused are broadcast that has gone, and the buffer behind the pause
 * is that much further from live every second it sits there, so a station
 * rejoins the broadcast rather than resuming an old one.
 */
function resumePlayback() {
  const source = player.source;
  if (!source) return;
  if (IS_ANDROID && source.nativeRestored) {
    // A persisted native snapshot can outlive Media3's prepared item after the
    // Android process is reclaimed. Rebuild the route on this explicit user
    // action; an active background session never reaches this resume path.
    source.nativeRestored = false;
    play(source, { volume: player.target });
    return;
  }
  player.paused = false;
  if (IS_ANDROID) {
    androidPlaybackStatus = "buffering";
    resetAndroidPositionSample();
    const generation = player.nativeGeneration;
    const transport = { generation, action: "resume" };
    androidTransportPending = transport;
    invalidateAndroidStateRequests();
    markPlaying(true);
    setStatus("Resuming", "busy");
    let reconcile = false;
    androidCommand("resume").then((nativeState) => {
      if (androidTransportPending === transport && player.nativeGeneration === generation) {
        applyAndroidPlaybackState(nativeState);
      }
    }).catch((error) => {
      if (androidTransportPending === transport && player.nativeGeneration === generation) {
        player.paused = true;
        androidPlaybackStatus = "paused";
        markPlaying(false);
        setStatus("Paused", "");
        say("Could not resume: " + String(error), "bad");
        reconcile = true;
      }
    }).finally(() => {
      if (androidTransportPending === transport) {
        androidTransportPending = null;
        renderAndroidMiniPlayer();
        if (reconcile) refreshAndroidPlayback({ allowHidden: true });
      }
    });
    return;
  }
  if (source.kind === "folder") {
    markPlaying(true);
    setStatus("Playing your music", "on");
    playLoadedAudio(playGeneration);
    return;
  }
  play(source, { volume: player.target });
}

function togglePlay() {
  if (player.paused) {
    resumePlayback();
    return;
  }
  if (player.playing) {
    stopPlayback();
    return;
  }
  const recent = recentStations().find(station => station.id === state.settings.lastStation);
  const last = stationById(state.settings.lastStation)
    || (recent && resolveRecentStation(recent))
    || state.stations[0] || currentRecentStations()[0];
  if (last) playStation(last);
  else say("no stations yet — add one", "bad");
}

/**
 * The keyboard's media keys.
 *
 * Chromium gives them to whichever media session is active, which is this app
 * while the element is playing - but only to handlers that have been
 * registered. With none set, next and previous did nothing at all, and
 * play/pause and stop reached the <audio> element directly, behind the app's
 * back: the sound went and the app never learned, so the face kept saying ON
 * AIR over silence. These put the keys on the same functions the buttons use.
 *
 * The session only exists while something is playing, so a key pressed from
 * standby does not reach us - starting from cold is still the play button's
 * job, or a global shortcut, which would have to take the keys off every other
 * player on the machine to do it.
 */
function wireMediaKeys() {
  if (IS_ANDROID || !("mediaSession" in navigator)) return;
  const on = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, () => {
        if (activeWindowActions.size || ringing) return;
        handler();
      });
    } catch {
      // An action this build does not know is not worth failing the rest over.
    }
  };
  on("play", () => {
    if (player.paused) resumePlayback();
    else if (!player.playing) togglePlay();
  });
  on("pause", () => pausePlayback());
  on("stop", () => stopPlayback());
  on("nexttrack", () => step(1));
  on("previoustrack", () => step(-1));
}

/** Which tab is in front. */
const currentPane = () => $$(".tab").find(tab => tab.classList.contains("on"))?.dataset.pane || "";

function androidPlaybackControlReady() {
  if (!player.source || androidPlayPendingGeneration !== null || androidTransportPending ||
      androidPlaybackStatus === "connecting") return false;
  if (androidPlaybackStatus === "paused" || androidPlaybackStatus === "error") return true;
  // A startForegroundService acknowledgment can precede the service's player.
  // Only a progressing session is ready to honor Pause; Stop can cancel earlier.
  return (androidPlaybackStatus === "playing" || androidPlaybackStatus === "buffering") &&
    androidReadyGeneration === player.nativeGeneration;
}

function renderAndroidMiniPlayer() {
  if (!IS_ANDROID) return;
  const action = androidPlaybackStatus === "error" ? "Retry"
    : androidPlaybackStatus === "paused" || !player.source ? "Play" : "Pause";
  $("#btn-play").setAttribute("aria-label", action + " playback");
  $("#btn-play").title = action + " playback";
  $("#btn-play").disabled = !!player.source && !androidPlaybackControlReady();
  $("#btn-stop-android").hidden = !player.source;
  const bar = $("#mini-player");
  const editorOpen = ($("#pane-radio").classList.contains("on") &&
      !$("#station-editor").classList.contains("hidden")) ||
    ($("#pane-alarms").classList.contains("on") &&
      !$("#alarm-editor").classList.contains("hidden"));
  bar.hidden = !player.source || androidPlaybackStatus === "idle" || currentPane() === "player" ||
    editorOpen || !!ringing;
  if (bar.hidden) return;

  const title = player.source.title || "Live radio";
  $("#mini-title").textContent = title;
  $("#mini-open").setAttribute("aria-label", `Open player for ${title}`);
  $("#mini-state").textContent = $("#statusline").textContent || "Connecting";
  const track = player.source.kind === "station" && state.settings.showMetadata === false
    ? "" : player.trackTitle || "";
  $("#mini-track").textContent = track;
  $("#mini-track").hidden = !track;

  const artwork = player.artwork;
  const image = $("#mini-art-image");
  if (artwork) {
    if (image.src !== artwork) image.src = artwork;
    image.hidden = false;
  } else {
    image.removeAttribute("src");
    image.hidden = true;
  }
  $("#mini-art-fallback").hidden = !!artwork;

  const paused = androidPlaybackStatus === "paused";
  const error = androidPlaybackStatus === "error";
  const toggle = $("#mini-toggle");
  toggle.classList.toggle("is-resumable", paused || error);
  toggle.disabled = !androidPlaybackControlReady();
  toggle.setAttribute("aria-label", `${error ? "Retry" : paused ? "Resume" : "Pause"} ${title}`);
}

function toggleAndroidPlayback() {
  if (!IS_ANDROID || !player.source) return togglePlay();
  if (ringing) return;
  if (!androidPlaybackControlReady()) return;
  if (androidPlaybackStatus === "error") {
    say("Trying " + (player.source.title || "this station") + " again");
    return play(player.source, { volume: player.target });
  }
  if (androidPlaybackStatus === "paused") return resumePlayback();
  if (androidPlaybackStatus === "connecting" && player.nativeGeneration === null) return;
  pausePlayback();
}

/**
 * Prev and next step through the list in front of you rather than always
 * through the saved stations: the browse results while that tab is open, the
 * shuffle folder while one of its tracks is playing, and the saved stations
 * otherwise. Stepping the saved list regardless would leave the browse
 * results with no way through them but the mouse, and would end a folder
 * shuffle the moment either button was pressed.
 */
function step(delta) {
  if (currentPane() === "browse") {
    if (browseResults.length) stepBrowse(delta);
    return;
  }
  if (player.source && player.source.kind === "folder") {
    stepFolder(delta);
    return;
  }
  if (stationRecentOnly) {
    stepRecent(delta);
    return;
  }
  const list = visibleStations;
  if (!list.length) return;
  const here = list.findIndex((s) => s.id === (player.source && player.source.stationId));
  const next = here < 0 ? (delta > 0 ? 0 : list.length - 1) : (here + delta + list.length) % list.length;
  playStation(list[next]);
}

function stepRecent(delta) {
  const visible = new Map(visibleStations.map(station => [station.id, station]));
  if (!visible.size) return;
  // Playback moves an entry to the top of Recent. Keep walking the order
  // the listener started with while looking up each station's current details.
  const previous = recentStepOrder && recentStepOrder.source === player.source ? recentStepOrder.ids : null;
  const ids = previous?.length === visible.size && previous.every(id => visible.has(id))
    ? previous : [...visible.keys()];
  const here = ids.indexOf(playingRecentStation(visibleStations)?.id);
  const next = here < 0 ? (delta > 0 ? 0 : ids.length - 1) : (here + delta + ids.length) % ids.length;
  playStation(visible.get(ids[next]));
  recentStepOrder = { source: player.source, ids, query: $("#station-filter").value.trim().toLowerCase() };
}

/** Through the browse results, in the order they are shown. */
function stepBrowse(delta) {
  const exact = browseResults.findIndex(station => sameStream(station.url, player.source?.url));
  const here = exact >= 0 ? exact : browseResults.findIndex(browsePlaying);
  // Nothing from this list is playing yet, so start at the end the button
  // points at rather than somewhere in the middle.
  const next =
    here < 0
      ? browseResults[delta > 0 ? 0 : browseResults.length - 1]
      : browseResults[(here + delta + browseResults.length * 2) % browseResults.length];
  previewBrowse(next);
}

/**
 * Through the shuffle folder. Next draws again, which is what the end of a
 * track already does; prev returns to the track actually played before this
 * one, since a "previous" that draws at random is not a previous at all.
 */
function stepFolder(delta) {
  if (delta < 0) {
    const back = folderHistory.pop();
    if (back) {
      play(back);
      return;
    }
  }
  // The backup folder is a marker, not a path a folder scan could open: it
  // is what a station that gave up falls back to, and it has its own picker.
  if (player.source.folder === BACKUP) {
    playBackupTrack("next track from the backup folder", { volume: player.target });
    return;
  }
  playRandomFromFolder(player.source.folder);
}

// --------------------------------------------------------------- browse ---

/*
 * The radio-browser.info directory: a public catalogue of internet radio,
 * kept by the people who listen to it. The searching happens in Rust, which
 * picks one of the volunteer mirrors, says which app is calling, and hands
 * back a page already cleaned up. Nothing here is saved until ADD is
 * pressed - a row is a candidate, not a station.
 */

/** Rows per request. Two screenfuls: enough to browse, small enough to be quick. */
const BROWSE_PAGE = 40;
/** The backend deliberately caps directory traversal rather than pretending it is finite. */
const BROWSE_MAX_OFFSET = 1000;
/** What the directory calls each chosen filter, and what to call it in a list. */
let browseTag = "";
let browseTagLabel = "";
let browseCountry = "";
let browseCountryLabel = "";
/** The directory's own name for a format, and which band of the bitrate
 *  dropdown to match - a round number, or "low" and "high" for the tails. */
let browseCodec = "";
let browseBitrate = "";
/** The directory's global lists, and the narrowed ones it works out for us. */
let browseCountries = null;
let browseTags = null;
const BROWSE_FACET_CACHE_LIMIT = 32;
const browseFacets = new Map();
const browseFacetRequests = new Map();
let browseResults = [];
/** The text query that produced `browseResults`; edits apply only on Search. */
let browseName = "";
/** The genre label of the search that produced `browseResults`, for Save. */
let browseResultsTagLabel = "";
/**
 * How long a dropdown waits for the next change before it searches. WebView2
 * changes a closed dropdown once per arrow key, and every change would
 * otherwise start a search and a facet tally of up to several megabytes -
 * arrowing past twenty countries would ask a volunteer mirror for twenty of
 * each.
 */
const BROWSE_FILTER_SETTLE_MS = 350;
let browseFilterTimer = null;
/** Where the next page starts, counted in what the directory offered. */
let browseOffset = 0;
let browseMore = false;
let browseLimited = false;
let browseBusy = false;
let browseError = "";
let browseLooked = false;
/** Whether the current result query has completed successfully. */
let browseSearched = false;
let browseCountriesLoading = null;
let browseTagsLoading = null;
const pendingBrowseAdds = new Set();
/**
 * Which search the list belongs to. Changing a filter while one is in flight
 * used to be dropped on the floor: the dropdowns showed the new filter, the
 * list showed the old results, and MORE then paged the new query from the old
 * query's offset. The newest request wins instead, and an older one that
 * lands late is thrown away.
 */
let browseRequest = 0;
/** The same, per dropdown, for the tallies that narrow one filter by the other. */
const browseNarrows = new Map();

/**
 * Match `directory_endpoint_key` on Windows. Two schemes or request targets
 * can serve different stations, even when they share a host and most of a path.
 * Other platforms retain the original directory stream key.
 */
const streamKey = (u) => {
  const url = (u || "").trim();
  const suffixAt = url.search(/[?#]/);
  const address = suffixAt < 0 ? url : url.slice(0, suffixAt);
  const bare = address.replace(/^https?:\/\//i, "");
  const pathAt = bare.search(/[/\\]/);
  const authority = pathAt < 0 ? bare : bare.slice(0, pathAt);
  let path = pathAt < 0 ? "" : bare.slice(pathAt);
  const hostAt = authority.lastIndexOf("@") + 1;
  const host = authority.slice(hostAt).replace(/[A-Z]+/g, upper => upper.toLowerCase());
  const suffix = suffixAt < 0 ? "" : url.slice(suffixAt);
  if (IS_WINDOWS_DESKTOP) {
    const scheme = address.match(/^https?:\/\//i)?.[0];
    return scheme ? scheme.toLowerCase() + authority.slice(0, hostAt) + host + (path || "/") + suffix : url;
  }
  const foldEscapes = (value) => value.replace(/%[0-9a-f]{2}/gi, escape => escape.toLowerCase());
  const server = foldEscapes(authority.slice(0, hostAt)) + host;
  if (!suffix) path = path.replace(/\/+$/, "");
  else if (suffix.startsWith("?") && path === "/") path = "";
  return server + foldEscapes(path) + suffix;
};

const sameStream = (a, b) => {
  const key = streamKey(a);
  return !!key && key === streamKey(b);
};

/**
 * The checked address helps restore focus when a higher-voted submission
 * takes over. Every address in the group can establish a duplicate.
 */
const browseStreamOf = (st) => st.resolvedUrl || st.url;
const browseAddresses = (st) => [st.url, st.resolvedUrl, ...(st.aliases || [])].filter(Boolean);
const MAX_DIRECTORY_UUIDS = 256;

function directoryUuidsOf(...stations) {
  if (!IS_WINDOWS_DESKTOP) return [];
  const uuids = new Set();
  for (const station of stations) {
    if (!station) continue;
    for (const value of [station.uuid, ...(station.aliasUuids || []), ...(station.directoryUuids || [])]) {
      const uuid = typeof value === "string" ? value.trim().toLowerCase() : "";
      if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(uuid)) uuids.add(uuid);
      if (uuids.size === MAX_DIRECTORY_UUIDS) return [...uuids];
    }
  }
  return [...uuids];
}

function sameSavedStream(a, b) {
  if (sameStream(a.url, b.url)) return true;
  if (IS_WINDOWS_DESKTOP) {
    const uuids = new Set(directoryUuidsOf(a));
    if (directoryUuidsOf(b).some(uuid => uuids.has(uuid))) return true;
  } else {
    const id = a.directoryStreamId;
    if (id?.startsWith("v2:") && id === b.directoryStreamId) return true;
    if (b.legacyDirectoryStreamIds?.includes(id) || a.legacyDirectoryStreamIds?.includes(b.directoryStreamId)) return true;
  }
  if (a.resolvedUrl || a.aliases?.length) {
    const addresses = new Set(browseAddresses(a).map(streamKey));
    return browseAddresses(b).some(url => addresses.has(streamKey(url)));
  }
  return sameStream(a.url, b.resolvedUrl) || (b.aliases || []).some(url => sameStream(a.url, url));
}

const browseSaved = (st) => state.stations.some((station) => sameSavedStream(station, st));
const browseSaving = (st) => Array.from(pendingBrowseAdds).some((station) => sameSavedStream(station, st));
const browsePlaying = (st) => player.source?.kind === "station" && sameSavedStream(player.source, st);

/** A saved station's tag, held to the editor's 24 characters as `first_tag` is. */
const stationTag = (text) => Array.from(String(text || "").trim()).slice(0, 24).join("").trimEnd();
const browseStationTag = (station) => stationTag(browseResultsTagLabel || station.tag);

function mergeBrowseResults(stations) {
  const previousCount = browseResults.length;
  const groups = [];
  const byStream = new Map();
  const byUuid = new Map();
  const keepWinner = (group, candidate) => {
    const votes = Number(candidate.station.votes) || 0;
    const keptVotes = Number(group.station.votes) || 0;
    if (votes > keptVotes || (votes === keptVotes && candidate.winnerIndex < group.winnerIndex)) {
      group.station = candidate.station;
      group.winnerIndex = candidate.winnerIndex;
    }
  };
  const addAddresses = (group, addresses) => {
    for (const address of addresses) {
      group.addresses.add(address);
      byStream.set(streamKey(address), group);
    }
  };
  const addUuids = (group, uuids) => {
    for (const uuid of uuids) {
      group.uuids.add(uuid);
      byUuid.set(uuid, group);
    }
  };

  for (const [index, station] of [...browseResults, ...stations].entries()) {
    const addresses = browseAddresses(station);
    const uuids = directoryUuidsOf(station);
    const matching = [...new Set([
      ...addresses.map(address => byStream.get(streamKey(address))), ...uuids.map(uuid => byUuid.get(uuid)),
    ].filter(Boolean))];
    matching.sort((a, b) => a.index - b.index);
    const candidate = { index, station, winnerIndex: index, addresses: new Set(), uuids: new Set(),
      artworkUrls: stationArtworkUrls(station.favicon, station.artworkUrls) };
    const group = matching[0] || candidate;
    if (!matching.length) groups.push(group);
    keepWinner(group, candidate);
    group.artworkUrls = stationArtworkUrls(group.station.favicon, group.artworkUrls, candidate.artworkUrls);
    for (const other of matching.slice(1)) {
      keepWinner(group, other);
      group.artworkUrls = stationArtworkUrls(group.station.favicon, group.artworkUrls, other.artworkUrls);
      addAddresses(group, other.addresses);
      addUuids(group, other.uuids);
      other.merged = true;
    }
    addAddresses(group, addresses);
    addUuids(group, uuids);
  }

  const previous = [];
  const added = [];
  for (const group of groups) {
    if (group.merged) continue;
    const { station, addresses, artworkUrls } = group;
    addresses.delete(station.url);
    addresses.delete(station.resolvedUrl);
    const target = group.index < previousCount ? previous : added;
    const row = { ...station, aliases: [...addresses], artworkUrls: artworkUrls.filter(url => url !== station.favicon) };
    if (IS_WINDOWS_DESKTOP) row.directoryUuids = directoryUuidsOf(station, { directoryUuids: [...group.uuids] });
    target.push(row);
  }
  browseResults = previous.concat(added.sort(byCountryThenName));
  return previous.length;
}

/** Learn aliases only from groups with corroborated endpoints or listing UUIDs. */
function rememberBrowseDirectoryUuids() {
  if (!IS_WINDOWS_DESKTOP || setupRestorePending || configLoadError) return;
  const byEndpoint = new Map();
  const byUuid = new Map();
  for (const row of browseResults) {
    const uuids = directoryUuidsOf(row);
    if (!uuids.length) continue;
    const identity = { directoryUuids: uuids };
    for (const address of browseAddresses(row)) byEndpoint.set(streamKey(address), identity);
    for (const uuid of uuids) byUuid.set(uuid, identity);
  }
  if (!byUuid.size) return;

  const directoryEvidence = (station) => {
    const known = directoryUuidsOf(station);
    const updated = directoryUuidsOf(station, byEndpoint.get(streamKey(station.url)),
      ...known.map(uuid => byUuid.get(uuid)));
    return updated.length > known.length ? updated : null;
  };
  if (pendingBrowseAdds.size || state.stations.some(directoryEvidence)) {
    void saveStations({ directoryEvidence, onSuccess: refreshBrowseIndicators });
  }
  const recent = recentStations();
  const enriched = recent.map(station => {
    const directoryUuids = directoryEvidence(station);
    return directoryUuids ? { ...station, directoryUuids } : station;
  });
  if (enriched.some((station, index) => station !== recent[index])) {
    state.settings.recentStations = enriched;
    saveSettings(null, "recentStations");
  }
}

/**
 * How each new page reads: country first, then the station name.
 *
 * Already loaded rows keep their place when MORE arrives. Sorting the entire
 * list would repeatedly move stations without a country to the bottom, making
 * them look like new results while the new stations appeared above them.
 * Countries drop a leading "The" the way the country dropdown does, and a
 * station without a country sorts last within its page.
 */
function byCountryThenName(a, b) {
  const country = (c) => {
    const lower = (c || "").trim().toLowerCase();
    return lower.startsWith("the ") ? lower.slice(4) : lower;
  };
  const one = country(a.country);
  const two = country(b.country);
  if (!one !== !two) return one ? -1 : 1;
  return one.localeCompare(two) || (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" });
}

/** What the chosen option calls itself, as opposed to what it is worth. */
const labelOf = (select) => {
  const picked = select.selectedOptions[0];
  return (picked && picked.dataset.label) || "";
};

function browseNote(text, mood) {
  const note = $("#browse-note");
  note.className = "editor-note" + (mood ? " " + mood : "");
  note.textContent = text;
}

const browseBitrateLabel = (value) => value === "low" ? "Under 48 kbps"
  : value === "high" ? "Over 320 kbps" : value ? `${value} kbps` : "";

function activeBrowseFilters() {
  return [
    ["name", browseName, `Name: ${browseName}`],
    ["country", browseCountry, browseCountryLabel || browseCountry],
    ["tag", browseTag, browseTagLabel || browseTag],
    ["codec", browseCodec, browseCodec],
    ["bitrate", browseBitrate, browseBitrateLabel(browseBitrate)],
  ].filter(([, value]) => value);
}

function updateBrowseResetVisibility() {
  $("#browse-reset").hidden = !activeBrowseFilters().length && !$("#browse-query").value.trim();
}

function renderBrowseFilters() {
  const container = $("#browse-active-filters");
  const filters = activeBrowseFilters();
  container.replaceChildren();
  container.hidden = !filters.length;
  for (const [key, , label] of filters) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "browse-filter-chip";
    chip.dataset.filter = key;
    chip.textContent = `${label} ×`;
    chip.title = `Remove ${label}`;
    chip.setAttribute("aria-label", chip.title);
    chip.addEventListener("click", () => {
      const request = clearBrowseFilter(key);
      // The clicked chip disappears immediately; leave keyboard users at the
      // remaining filters instead of dropping focus onto the document.
      ($("#browse-active-filters").children[0] || $("#browse-query")).focus();
      return request;
    });
    container.append(chip);
  }
  updateBrowseResetVisibility();
}

function clearBrowseFilter(key) {
  if (key === "name") { browseName = ""; $("#browse-query").value = ""; }
  if (key === "country") { browseCountry = ""; browseCountryLabel = ""; }
  if (key === "tag") { browseTag = ""; browseTagLabel = ""; }
  if (key === "codec") browseCodec = "";
  if (key === "bitrate") browseBitrate = "";
  if (key !== "name") $("#browse-" + key).value = "";
  return browseSearch(false, browseName);
}

function clearBrowseFilters() {
  browseName = browseCountry = browseCountryLabel = browseTag = browseTagLabel = browseCodec = browseBitrate = "";
  for (const id of ["query", "country", "tag", "codec", "bitrate"]) $("#browse-" + id).value = "";
  $("#browse-query").focus();
  return browseSearch(false);
}

/** Search once a dropdown has stopped changing; see `BROWSE_FILTER_SETTLE_MS`. */
function scheduleBrowseSearch() {
  clearTimeout(browseFilterTimer);
  browseFilterTimer = setTimeout(() => {
    browseFilterTimer = null;
    return browseSearch(false);
  }, BROWSE_FILTER_SETTLE_MS);
}

/** Run a search. `more` adds the next page instead of starting over. */
async function browseSearch(more, nameOverride, { refreshFacets = false } = {}) {
  // A dropdown change still settling owns the next request. Paging the old
  // query from its old offset would fill the list with stations the dropdowns
  // no longer describe, so More runs the new search instead.
  if (more && browseFilterTimer !== null) more = false;
  if (more && (browseBusy || !browseMore)) return;
  if (!more) {
    clearTimeout(browseFilterTimer);
    browseFilterTimer = null;
  }
  const trigger = document.activeElement;
  const restoreListFocus = trigger?.classList.contains("browse-more") || trigger?.classList.contains("browse-retry");
  let firstNewRow = more ? browseResults.length : 0;
  const mine = ++browseRequest;
  const couldLoadMore = browseMore;
  browseBusy = true;
  browseError = "";
  const name = more ? browseName : nameOverride ?? $("#browse-query").value.trim();
  if (!more) {
    browseName = name;
    browseResultsTagLabel = browseTagLabel;
    browseSearched = false;
    browseResults = [];
    browseOffset = 0;
    browseMore = false;
    browseLimited = false;
    $("#browse-list").scrollTop = 0;
    // Search is also the retry affordance for an initial list that failed.
    // Successful lists stay cached, and concurrent retries share one request.
    loadBrowseFilters(refreshFacets);
    renderBrowseFilters();
  }
  browseNote(more ? "Fetching more…" : "Searching the directory…");
  if (more && browseResults.length > 0) syncBrowseBusyState();
  else renderBrowse();
  try {
    const offset = browseOffset;
    const page = await invoke("browse_stations", {
      query: {
        name,
        tag: browseTag,
        countryCode: browseCountry,
        codec: browseCodec,
        bitrate: browseBitrate,
        limit: BROWSE_PAGE,
        offset,
      },
    });
    // A newer search started while this one was out: that one owns the list,
    // the offset and the note now.
    if (mine !== browseRequest) return;
    // Step over what the directory offered, not over what survived the tidy:
    // an offset counted in survivors walks back over ground already covered.
    browseOffset += page.offered;
    // A duplicate can land on a later page when another submission sorts by a
    // different name. Keep one row, but let votes choose it across pages just
    // as the backend already does within one page.
    firstNewRow = mergeBrowseResults(page.stations);
    rememberBrowseDirectoryUuids();
    // `offered` is counted before cleanup, so zero surviving rows cannot mean
    // end-of-results. Rust applies the explicit offset cap and reports this.
    browseMore = typeof page.hasMore === "boolean"
      ? page.hasMore
      : page.offered >= BROWSE_PAGE && offset < BROWSE_MAX_OFFSET;
    browseLimited = !!page.limited;
    browseSearched = true;
    browseNote(
      browseLimited
        ? "Directory limit reached. Narrow your search for a smaller result set."
        : browseResults.length
        ? "From radio-browser.info · Listen to try a station. Save to keep it."
        : browseMore
          ? "Nothing usable was on this page — try More stations."
          : "Nothing in the directory matches that."
    );
  } catch (e) {
    if (mine !== browseRequest) return;
    // A transient failure on MORE leaves the same page available to retry.
    browseMore = more && couldLoadMore;
    browseError = String(e);
    browseNote(`${more ? "Could not load more stations" : "Could not reach the directory"}. ${browseError}`, "bad");
  } finally {
    if (mine === browseRequest) {
      browseBusy = false;
      const canRestoreFocus = restoreListFocus &&
        (document.activeElement === document.body || document.activeElement === trigger);
      renderBrowse();
      if (canRestoreFocus) {
        const list = $("#browse-list");
        const rows = Array.from(list.children).filter((row) => row.classList.contains("browse-row"));
        const retry = list.querySelector(".browse-retry") || list.querySelector(".browse-more");
        const target = (browseError ? retry : rows[firstNewRow]?.querySelector(".browse-listen")) ||
          retry || rows[rows.length - 1]?.querySelector(".browse-listen") ||
          list.querySelector(".browse-clear") || $("#browse-query");
        target.focus({ preventScroll: true });
      }
    }
  }
}

const asCountry = (c) => [c.code, c.name, c.stations];
const asTag = (t) => [t.value, t.name, t.stations];

/**
 * Fetch the whole-directory lists. Once a run: neither the countries of the
 * world nor the directory's busiest genres change while the app is open, and
 * both are a convenience - searching still works if they will not load.
 */
function loadBrowseFilters(refreshFacets = false) {
  if (!browseCountries && !browseCountriesLoading) {
    browseCountriesLoading = invoke("browse_countries")
      .then((countries) => { browseCountries = countries; })
      .catch(() => say("could not load the country list", "bad"))
      .finally(() => {
        browseCountriesLoading = null;
        return refreshBrowseCountries();
      });
  }
  if (!browseTags && !browseTagsLoading) {
    browseTagsLoading = invoke("browse_tags")
      .then((tags) => { browseTags = tags; })
      .catch(() => say("could not load the genre list", "bad"))
      .finally(() => {
        browseTagsLoading = null;
        return refreshBrowseTags();
      });
  }
  return Promise.all([refreshBrowseFilters(refreshFacets), browseCountriesLoading, browseTagsLoading]);
}

/** Reuse an in-flight tally even when a new submission asks to refresh it. */
function facetsFor(query, refresh) {
  const key = JSON.stringify(query);
  if (browseFacetRequests.has(key)) return browseFacetRequests.get(key);
  const cached = browseFacets.get(key);
  browseFacets.delete(key);
  if (cached && !refresh) {
    browseFacets.set(key, cached);
    return Promise.resolve(cached);
  }
  const request = invoke("browse_facets", { query }).then((facets) => {
    browseFacetRequests.delete(key);
    browseFacets.set(key, facets);
    if (browseFacets.size > BROWSE_FACET_CACHE_LIMIT) {
      browseFacets.delete(browseFacets.keys().next().value);
    }
    return facets;
  }, (error) => {
    browseFacetRequests.delete(key);
    throw error;
  });
  browseFacetRequests.set(key, request);
  return request;
}

/**
 * A facet tally under everything else that is currently filtering.
 *
 * Only what is actually set goes in, so that the two dropdowns asking with
 * nothing but a format between them build the same question - and so share
 * the one tally rather than each fetching it.
 */
function facetQuery(base, omit) {
  const query = {};
  if (browseName) query.name = browseName;
  if (base.countryCode) query.countryCode = base.countryCode;
  if (base.tag) query.tag = base.tag;
  // `omit` leaves out the filter the answer is for. Counting formats under the
  // chosen format would only ever report the format already chosen.
  if (browseCodec && omit !== "codec") query.codec = browseCodec;
  if (browseBitrate && omit !== "bitrate") query.bitrate = browseBitrate;
  // This preserves a genre outside the busiest buckets without self-filtering
  // the genre tally. Only that dropdown passes a retained selection.
  if (base.retainTag) query.retainTag = base.retainTag;
  return query;
}

function refreshBrowseTags(refresh) {
  const selector = "#browse-tag";
  if (browseCountry || browseName || browseCodec || browseBitrate) {
    const query = facetQuery({ countryCode: browseCountry, retainTag: browseTag });
    return narrow(selector, facetsFor(query, refresh), (f) => f.tags, asTag, "genre");
  }
  invalidateBrowseNarrow(selector);
  // The global list contains only the most popular genres. Omission does
  // not tell us whether a genre selected from a narrower tally has matches.
  setBrowseOptions(selector, browseTags || [], asTag, browseTag, browseTagLabel, { missingCountIsZero: false });
  markBrowseFilterBusy($(selector), !!browseTagsLoading);
}

function refreshBrowseCountries(refresh) {
  const selector = "#browse-country";
  if (browseTag || browseName || browseCodec || browseBitrate) {
    const query = facetQuery({ tag: browseTag });
    return narrow(selector, facetsFor(query, refresh), (f) => f.countries, asCountry, "country");
  }
  invalidateBrowseNarrow(selector);
  setBrowseOptions(selector, browseCountries || [], asCountry, browseCountry, browseCountryLabel,
    { missingCountIsZero: !!browseCountries });
  markBrowseFilterBusy($(selector), !!browseCountriesLoading);
}

/**
 * Point each dropdown at what the other filters leave. The tally can be
 * megabytes, so filter changes reuse cached requests. Submitting a search
 * refreshes counts alongside the result page.
 */
async function refreshBrowseFilters(refresh) {
  const jobs = [refreshBrowseTags(refresh), refreshBrowseCountries(refresh)];
  // The fixed lists are only worth counting once something else is narrowing
  // them. With nothing set the answer would be the whole directory, and a
  // tally is megabytes - the browse tab is meant to cost nothing until asked.
  const place = { countryCode: browseCountry, tag: browseTag };
  const anywhereElse = !!browseName || !!browseCountry || !!browseTag;
  if (anywhereElse || !!browseBitrate) {
    const query = facetQuery(place, "codec");
    jobs.push(narrowFixed("#browse-codec", facetsFor(query, refresh), (f) => f.codecs, "format"));
  } else {
    resetFixed("#browse-codec");
  }
  if (anywhereElse || !!browseCodec) {
    const query = facetQuery(place, "bitrate");
    jobs.push(narrowFixed("#browse-bitrate", facetsFor(query, refresh), (f) => f.bitrates, "bitrate"));
  } else {
    resetFixed("#browse-bitrate");
  }

  await Promise.all(jobs);
}

/** What that dropdown is filtering by right now, read fresh rather than kept. */
const filterNow = (selector) =>
  selector === "#browse-tag"
    ? { value: browseTag, label: browseTagLabel }
    : { value: browseCountry, label: browseCountryLabel };

/** Rebuild one dropdown from a facet tally, saying so while it is fetched. */
/**
 * Format and bitrate are fixed lists - five formats the player can open, and
 * nine bands of bitrate - so they are annotated rather
 * than rebuilt: each option keeps its place and gains a count, and one with
 * nothing behind it is disabled rather than removed. A short list that
 * reshuffles as you narrow is harder to use than one that greys out.
 */
function annotateFixed(selector, buckets, sampled) {
  const select = $(selector);
  const counts = new Map((buckets || []).map((b) => [b.key, b.stations]));
  Array.prototype.forEach.call(select.options, (option, index) => {
    // Index 0 is "Any format" / "Any bitrate", which is always available.
    if (index === 0) return;
    if (!option.dataset.label) option.dataset.label = option.textContent;
    const stations = counts.get(option.value) || 0;
    option.textContent = `${option.dataset.label} (${stations}${sampled ? "+" : ""})`;
    // A filter still filtering stays selectable even at zero, or the dropdown
    // would refuse to offer what it is currently set to.
    // A sampled zero only says the option was absent from the first 5,000
    // rows. It cannot prove the rest of the directory has none.
    option.disabled = !sampled && stations === 0 && option.value !== select.value;
  });
}

/**
 * Say a dropdown is waiting for its counts. Disabling is how the others say
 * it, but the one with keyboard focus stays usable: Chromium blurs a focused
 * control that stays disabled past a frame and never hands focus back, which
 * left anyone changing filters from the keyboard stranded on the page.
 */
function markBrowseFilterBusy(select, busy) {
  select.setAttribute("aria-busy", String(busy));
  select.disabled = busy && document.activeElement !== select;
}

/** Back to plain labels, for when nothing is narrowing these any more. */
function invalidateBrowseNarrow(selector) {
  browseNarrows.set(selector, (browseNarrows.get(selector) || 0) + 1);
  markBrowseFilterBusy($(selector), false);
}

function resetFixed(selector) {
  invalidateBrowseNarrow(selector);
  clearFixedCounts(selector);
}

function clearFixedCounts(selector) {
  Array.prototype.forEach.call($(selector).options, (option) => {
    if (option.dataset.label) option.textContent = option.dataset.label;
    option.disabled = false;
  });
}

async function narrowFixed(selector, request, pick, what) {
  const select = $(selector);
  const mine = (browseNarrows.get(selector) || 0) + 1;
  browseNarrows.set(selector, mine);
  clearFixedCounts(selector);
  markBrowseFilterBusy(select, true);
  try {
    const facets = await request;
    if (browseNarrows.get(selector) !== mine) return;
    annotateFixed(selector, pick(facets), facets.sampled);
  } catch {
    if (browseNarrows.get(selector) !== mine) return;
    // Leave the plain list rather than a half-annotated one.
    clearFixedCounts(selector);
    say(`could not work out which ${what}s are available`, "bad");
  } finally {
    if (browseNarrows.get(selector) === mine) markBrowseFilterBusy(select, false);
  }
}

async function narrow(selector, request, pick, unpack, what) {
  const select = $(selector);
  // A cached tally resolves a microtask later than an uncached one, so two of
  // these can be in flight on one dropdown and finish out of order. Newest
  // wins, and the selection is read when the answer lands rather than when it
  // was asked for - otherwise a slow tally snaps the dropdown back to what was
  // chosen minutes ago, without firing a change event to say so.
  const mine = (browseNarrows.get(selector) || 0) + 1;
  browseNarrows.set(selector, mine);
  const chosen = filterNow(selector);
  const fallback = selector === "#browse-tag" ? browseTags : browseCountries;
  setBrowseFallback(selector, fallback || [], unpack, chosen.value, chosen.label);
  markBrowseFilterBusy(select, true);
  try {
    const facets = await request;
    if (browseNarrows.get(selector) !== mine) return;
    const current = filterNow(selector);
    const globalEntries = selector === "#browse-tag" ? browseTags : browseCountries;
    setBrowseOptions(selector, pick(facets), unpack, current.value, current.label, { sampled: facets.sampled, globalEntries });
  } catch {
    if (browseNarrows.get(selector) !== mine) return;
    // The old list belongs to different filters. Replace its now-false counts
    // with the global uncounted choices, while keeping the current selection.
    const current = filterNow(selector);
    const currentFallback = selector === "#browse-tag" ? browseTags : browseCountries;
    setBrowseFallback(selector, currentFallback || [], unpack, current.value, current.label);
    say(`could not work out which ${what}s are available`, "bad");
  } finally {
    if (browseNarrows.get(selector) === mine) markBrowseFilterBusy(select, false);
  }
}

/**
 * Filter entries in the reader's alphabet, with a leading "The" set aside as
 * the country list has always filed it. Rust can only order by bytes, which
 * put Türkiye after Tuvalu and any accented genre after Z.
 */
function inBrowseOrder(entries) {
  const key = (name) => {
    const trimmed = String(name || "").trim();
    return /^the /i.test(trimmed) ? trimmed.slice(4) : trimmed;
  };
  return entries.sort((a, b) => key(a[1]).localeCompare(key(b[1]), undefined, { sensitivity: "base" }));
}

function setBrowseFallback(selector, entries, unpack, value, label) {
  const select = $(selector);
  while (select.options.length > 1) select.remove(1);
  inBrowseOrder(entries.map(unpack)).forEach(([optionValue, optionLabel]) => {
    const option = document.createElement("option");
    option.value = optionValue;
    option.dataset.label = optionLabel;
    option.textContent = optionLabel;
    select.append(option);
  });
  const known = Array.prototype.some.call(select.options, (option) => option.value === value);
  if (value && !known) {
    const option = document.createElement("option");
    option.value = value;
    option.dataset.label = label || value;
    option.textContent = label || value;
    select.append(option);
  }
  select.value = value;
}

/**
 * Rebuild a filter's options, keeping its "Any …" row and its selection. The
 * value is what the directory knows the thing as and the label is what a
 * person reads, which are not always the same string - so the label rides
 * along on the option for anything that saves it.
 */
function setBrowseOptions(selector, entries, unpack, value, label, {
  sampled = false, globalEntries, missingCountIsZero = !sampled,
} = {}) {
  const select = $(selector);
  const choices = new Map(entries.map(unpack).map(entry => [entry[0], entry]));
  if (sampled) {
    // An incomplete tally cannot rule out a country or genre. Offer the
    // missing global choices without repeating their whole-directory counts.
    for (const [optionValue, optionLabel] of (globalEntries || []).map(unpack)) {
      if (!choices.has(optionValue)) choices.set(optionValue, [optionValue, optionLabel]);
    }
  }
  if (value && !choices.has(value)) choices.set(value, [value, label || value, missingCountIsZero ? 0 : undefined]);

  while (select.options.length > 1) select.remove(1);
  inBrowseOrder([...choices.values()]).forEach(([optionValue, optionLabel, stations]) => {
    const option = document.createElement("option");
    option.value = optionValue;
    option.dataset.label = optionLabel;
    // A tally that hit its limit counted a slice of a big country, so what it
    // found is a floor. Say "312+" rather than passing it off as the total.
    option.textContent = stations === undefined ? optionLabel : `${optionLabel} (${stations}${sampled ? "+" : ""})`;
    select.append(option);
  });
  select.value = value;
}

/** Listen to a directory station without keeping it. */
function previewBrowse(st) {
  const lookup = stationArtworkLookup(st);
  play({
    kind: "station",
    url: st.url,
    title: st.name,
    subtitle: [st.country, st.tags].filter(Boolean).join("  ·  ") || "radio-browser.info",
    // What the directory has on file, so the line says something from the
    // start. Plenty of Shoutcast servers answer `ICY 200 OK` rather than an
    // HTTP status line, and the metadata probe cannot read those at all.
    meta: [st.codec, st.bitrate ? st.bitrate + " kbps" : ""].filter(Boolean).join("  ·  "),
    logo: knownStationArtwork(lookup)?.url || "",
    artworkUrls: lookup.urls,
    directoryArtworkKey: lookup.key,
    tag: browseStationTag(st),
    stationId: null,
    directoryStreamId: st.directoryStreamId,
    ...(IS_WINDOWS_DESKTOP ? { directoryUuids: directoryUuidsOf(st) } : {}),
    legacyDirectoryStreamIds: st.legacyDirectoryStreamIds,
    // Recent uses the directory's evidence for matching. The submitted URL
    // above is still the address to tune, and the evidence is kept in memory.
    resolvedUrl: st.resolvedUrl,
    aliases: st.aliases,
    // The directory's HLS flag describes the address its checker reached. It
    // can start hls.js directly only when that is also the address played;
    // behind a playlist or redirect, the probe finds a fresh manifest instead
    // of handing hls.js something that is not one.
    hls: !!st.hls && (!st.resolvedUrl || sameStream(st.url, st.resolvedUrl)),
  });
  // Nothing in the saved list is playing any more; both lists should say so.
  renderStations();
  refreshBrowseIndicators();
}

function addBrowseStation(st) {
  if (browseSaved(st) || browseSaving(st)) return;
  if (setupRestorePending) {
    say("Wait for settings recovery to finish, then try saving this station again.");
    return Promise.resolve(false);
  }
  // The genre that was searched for beats the directory's own first tag: it
  // is what this station is to the person keeping it. That is the genre of
  // the search that found the row, not a dropdown change still settling.
  const tag = browseStationTag(st);
  const lookup = stationArtworkLookup(st);
  const recent = matchRecentStation(recentStations(), null, st);
  const station = {
    id: newId(),
    name: st.name,
    url: st.url,
    directoryStreamId: st.directoryStreamId,
    ...(IS_WINDOWS_DESKTOP ? { directoryUuids: directoryUuidsOf(st) } : {}),
    tag,
    logo: knownStationArtwork(lookup)?.url || "",
    artworkUrls: lookup.urls,
    favorite: false,
  };
  if (recent && resolveRecentStation(recent) === recent) station.recentId = recent.id;
  pendingBrowseAdds.add(st);
  refreshBrowseIndicators();
  return saveStations({
    extraStation: station,
    extraStationMatch: st,
    artworkUrlForAdd: () => knownStationArtwork(lookup)?.url,
    onSuccess: (added) => {
      pendingBrowseAdds.delete(st);
      renderStations();
      renderAlarms();
      refreshBrowseIndicators();
      say(added ? st.name + " added to your stations" : "Already in your stations", "good");
    },
  }).finally(() => {
    pendingBrowseAdds.delete(st);
    refreshBrowseIndicators();
  });
}

function updateBrowseAddButton(add, station) {
  const saving = browseSaving(station);
  const saved = !saving && browseSaved(station);
  add.classList.toggle("done", saved);
  add.textContent = saving ? "Saving…" : saved ? "Saved" : "+ Save";
  add.title = saving ? "Saving station" : saved ? "Already in your stations" : "Add to your stations";
  add.disabled = saving || saved;
  add.setAttribute("aria-label", `${add.title}: ${station.name}`);
}

function updateBrowseListenButton(button, station) {
  const selected = browsePlaying(station);
  button.textContent = selected ? "Selected" : "Listen";
  button.setAttribute("aria-label", `Listen to ${station.name}`);
  button.setAttribute("aria-pressed", String(selected));
}

/** Update playback/save marks without replacing rows and throwing away focus. */
function refreshBrowseIndicators() {
  const rows = Array.from($("#browse-list").children).filter((row) => row.classList.contains("row"));
  rows.forEach((row, index) => {
    const station = browseResults[index];
    if (!station) return;
    row.classList.toggle("on", browsePlaying(station));
    const listen = row.querySelector(".browse-listen");
    if (listen) updateBrowseListenButton(listen, station);
    const add = row.children[row.children.length - 1];
    if (add?.matches("button")) updateBrowseAddButton(add, station);
  });
}

function sameBrowseRowData(a, b) {
  if (!a || !b) return false;
  return a.url === b.url &&
    a.resolvedUrl === b.resolvedUrl &&
    a.name === b.name &&
    (a.favicon || "") === (b.favicon || "") &&
    JSON.stringify(a.artworkUrls || []) === JSON.stringify(b.artworkUrls || []) &&
    (a.country || "") === (b.country || "") &&
    (a.tags || "") === (b.tags || "") &&
    (a.codec || "") === (b.codec || "") &&
    (a.bitrate || 0) === (b.bitrate || 0) &&
    !!a.hls === !!b.hls &&
    (a.directoryStreamId || null) === (b.directoryStreamId || null);
}

function syncBrowseBusyState() {
  const list = $("#browse-list");
  list.setAttribute("aria-busy", String(browseBusy));
  const more = list.querySelector(".browse-more");
  if (more) {
    more.textContent = browseBusy ? "Loading…" : "More stations";
    more.disabled = browseBusy;
  }
}

function createBrowseRow(st) {
  const li = document.createElement("li");
  li.className = "row browse-row";
  li._browseStation = st;
  li.dataset.url = st.url;
  li.dataset.streamUrl = browseStreamOf(st);
  if (browsePlaying(st)) li.classList.add("on");

  const mark = document.createElement("span");
  mark.className = "browse-station-mark";
  mark.setAttribute("aria-hidden", "true");
  stationThumbnail(mark, st, (st.name || "Radio").trim().slice(0, 2).toLocaleUpperCase(), { recoverArtwork: true });

  const name = document.createElement("span");
  name.className = "name";
  const b = document.createElement("b");
  b.textContent = st.name;
  b.title = st.name;
  const small = document.createElement("small");
  small.textContent = [st.country, st.tags].filter(Boolean).join(" · ") || "Internet radio";
  small.title = small.textContent;
  name.append(b, small);
  const format = document.createElement("span");
  format.className = "browse-format";
  format.textContent = [st.codec, st.bitrate ? `${st.bitrate} kbps` : "", st.hls ? "HLS" : ""]
    .filter(Boolean).join(" · ");
  format.title = format.textContent;
  const listen = document.createElement("button");
  listen.type = "button";
  listen.className = "gel browse-listen";
  updateBrowseListenButton(listen, li._browseStation);
  listen.addEventListener("click", (e) => {
    e.stopPropagation();
    return previewBrowse(li._browseStation);
  });
  li.append(mark, name, format, listen);

  const add = document.createElement("button");
  add.type = "button";
  add.className = "icon browse-save";
  updateBrowseAddButton(add, li._browseStation);
  add.addEventListener("click", (e) => {
    e.stopPropagation();
    return addBrowseStation(li._browseStation);
  });
  li.append(add);

  // Keep the generous pointer target; the two real buttons handle keyboard
  // input without nesting a Save button inside another accessible button.
  li.addEventListener("click", () => previewBrowse(li._browseStation));
  return li;
}

function renderBrowse() {
  const list = $("#browse-list");
  const scrollTop = list.scrollTop;
  const existingRows = Array.from(list.children).filter((row) => row.classList.contains("browse-row"));
  const canAppendRows = browseResults.length > 0 &&
    existingRows.length > 0 &&
    existingRows.length <= browseResults.length &&
    existingRows.every((row, index) => sameBrowseRowData(row._browseStation, browseResults[index]));

  list.setAttribute("aria-busy", String(browseBusy));
  $("#browse-count").textContent = browseResults.length
    ? `${browseResults.length} station${browseResults.length === 1 ? "" : "s"} loaded`
    : browseBusy ? "Searching…" : browseError ? "Search unavailable"
      : IS_WINDOWS_DESKTOP && browseMore ? "No usable stations on this page"
      : browseLimited ? (IS_WINDOWS_DESKTOP ? "Directory limit reached" : "No stations loaded")
      : browseSearched ? "No matches" : "Station directory";

  if (canAppendRows) {
    for (const child of Array.from(list.children)) {
      if (!child.classList.contains("browse-row")) list.removeChild(child);
    }
    existingRows.forEach((row, index) => {
      row._browseStation = browseResults[index];
      row.dataset.streamUrl = browseStreamOf(browseResults[index]);
    });
    for (let index = existingRows.length; index < browseResults.length; index++) {
      list.append(createBrowseRow(browseResults[index]));
    }
    refreshBrowseIndicators();
  } else {
    const focused = document.activeElement;
    const focusedRow = focused?.closest(".browse-row");
    const focusedStream = focusedRow?.dataset.streamUrl;
    const focusedSave = focused?.classList.contains("browse-save");
    releaseStationThumbnails(list);
    list.replaceChildren();

    if (!browseResults.length) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = browseBusy
        ? "Searching…"
        : browseError
          ? "The directory is unavailable. Try again in a moment."
        : browseMore
          ? "Nothing usable was on this page."
          : browseLimited
            ? "No usable stations in this directory window."
            : browseSearched
            ? "No stations match this search."
            : "Search for a station, or explore by country and genre.";
      if (!browseBusy && (browseError || (browseSearched && !browseMore && activeBrowseFilters().length))) {
        const action = document.createElement("button");
        action.type = "button";
        action.className = "gel " + (browseError ? "browse-retry" : "browse-clear");
        action.textContent = browseError ? "Try again" : "Clear filters";
        action.addEventListener("click", () => browseError
          ? browseSearch(browseMore, browseName, { refreshFacets: true })
          : clearBrowseFilters());
        li.append(action);
      }
      list.append(li);
    } else browseResults.forEach((st) => {
      const li = createBrowseRow(st);
      const listen = li.querySelector(".browse-listen");
      const add = li.querySelector(".browse-save");
      list.append(li);
      if (focusedStream && browseAddresses(st).some(address => sameStream(address, focusedStream))) {
        (focusedSave && !add.disabled ? add : listen).focus({ preventScroll: true });
      }
    });
  }

  list.scrollTop = scrollTop;
  if (!browseMore || (IS_WINDOWS_DESKTOP && browseError && !browseResults.length)) return;
  const tail = document.createElement("li");
  tail.className = "empty";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "gel browse-more";
  more.textContent = browseBusy ? "Loading…" : IS_WINDOWS_DESKTOP && browseError ? "Retry loading more" : "More stations";
  more.disabled = browseBusy;
  more.addEventListener("click", () => browseSearch(true));
  tail.append(more);
  list.append(tail);
  list.scrollTop = scrollTop;
}

/**
 * Fill the pane the first time it is opened, and not before: the directory is
 * somebody else's server, and an app nobody browses should not be calling it.
 */
function browseFirstLook() {
  // Reopening the pane retries only whichever initial list is still missing.
  loadBrowseFilters();
  if (browseLooked) return;
  browseLooked = true;
  browseSearch(false);
}

// --------------------------------------------------------------- alarms ---

let ringing = null;
let interruptedPlayback = null;
let ringWatchdog = null;
let autoStopTimer = null;
/** Set from the moment the give-up timeout fires until the ring is over. */
let givingUp = false;
let ringActionFailures = 0;
let ringCompletionIntent = null;
let latestAlarmOccurrence = null;
/** How long an alarm takes to recede once it has given up. */
const GIVE_UP_FADE_SECS = 6;
const RING_ACTION_RETRY_MS = 30000;
const MAX_RING_ACTION_FAILURES = 3;

/**
 * The fallback for everything: a random track from the backup folder. Used
 * when an alarm source will not make a sound, and when a station gives up
 * during ordinary listening.
 */
async function playBackupTrack(reason, opts = {}) {
  // Give this attempt its own quiet window. The watchdog stays armed on
  // purpose, so it guards the backup track too.
  player.lastProgress = Date.now();
  // Snapshotted before the await, not after: scanning the backup folder can
  // take seconds on a network share, and the ring can end - or start receding
  // - while it runs. Starting a track then would cancel the fade and bring the
  // alarm back at full volume after it had already given up.
  const generation = playGeneration;
  const stale = () => superseded(generation) || givingUp;
  try {
    const pick = IS_ANDROID
      ? await folderCommand("random_track", { path: state.settings.backupFolder || "" })
      : await invoke("backup_track");
    if (stale()) return false;
    rememberLeavingTrack(BACKUP);
    const title = pick.name.replace(/\.[^.]+$/, "");
    play(
      {
        kind: "folder",
        url: trackUrl(pick.path),
        path: pick.path,
        title,
        subtitle: reason || "from the backup folder",
        folder: BACKUP,
      },
      opts
    );
    // Say what is actually ringing, not what was supposed to.
    if (ringing) $("#ring-source").textContent = "Backup music · " + title;
    return true;
  } catch (e) {
    // Same again: a ring that has ended must not have its card rewritten.
    if (stale()) return false;
    if (ringing) {
      goSilent(String(e));
    } else {
      setStatus("Station unavailable", "error");
      showNowPlaying("Unable to connect", reason || "", String(e));
      stopPlayback(true);
      markPlaying(false);
    }
    return false;
  }
}

/** Both media paths failed. The last resort bypasses the WebView decoder. */
async function goSilent(why) {
  const ring = ringing;
  if (!ring || IS_ANDROID || ring.emergencyTone === "starting" || ring.emergencyTone === "playing") return;
  clearInterval(ringWatchdog);
  ringWatchdog = null;
  stopPlayback(true);
  markPlaying(false);
  ring.emergencyTone = "starting";
  $("#ringcard").classList.add("silent");
  $("#ring-trigger").textContent = "Alarm · emergency tone";
  $("#ring-source").textContent = "Starting built-in alarm tone…";
  $("#ring-note").textContent = why || "The alarm source and backup are unavailable.";
  try {
    await invoke("start_emergency_tone", {
      alarmId: ring.alarmId, occurrenceId: String(ring.occurrenceId ?? ""),
    });
    // Native occurrence checks also reject a request queued before Dismiss,
    // Snooze, or replacement. A late reply must not rewrite the new card.
    if (ringing !== ring) return;
    ring.emergencyTone = "playing";
    $("#ring-source").textContent = "Built-in emergency tone";
    $("#ring-note").textContent = (why ? why + ". " : "") +
      "Using the offline alarm tone. Check your audio output and volume.";
  } catch (error) {
    if (ringing !== ring) return;
    ring.emergencyTone = "failed";
    $("#ring-trigger").textContent = "Alarm · no sound";
    $("#ring-source").textContent = "Emergency audio unavailable";
    $("#ring-note").textContent = (why ? why + ". " : "") +
      "Could not start the built-in tone: " + error + ". Check your audio output.";
  }
}

function emergencyToneArgs(ring) {
  return { alarmId: ring.alarmId, occurrenceId: String(ring.occurrenceId ?? "") };
}

/**
 * Watch a ringing alarm by whether audio is actually arriving.
 *
 * `audio.paused` goes false the moment `play()` is called, so a one-shot
 * check on it is satisfied by any station that answers and then serves
 * silence - which is precisely the failure this guard exists for. A progress
 * timestamp catches that, and also a stream that starts and hangs mid-ring,
 * which fires neither `error` nor `ended`.
 */
function armRingWatchdog(quietMs, note, reason) {
  clearInterval(ringWatchdog);
  ringWatchdog = setInterval(() => {
    if (!ringing) {
      clearInterval(ringWatchdog);
      ringWatchdog = null;
      return;
    }
    if (Date.now() - player.lastProgress <= quietMs) return;

    // One fallback per quiet window rather than one per tick.
    player.lastProgress = Date.now();
    if (player.backupAttempts++ >= 3) {
      goSilent("nothing has made a sound after four attempts");
      return;
    }
    $("#ring-note").textContent = note;
    // Read the volume now rather than capturing it when the ring started, so
    // turning it down mid-ring survives a fallback.
    playBackupTrack(reason, { volume: ringing.volume });
  }, 1000);
}

function syncRingSnoozeUi(snoozeDisabled, actionPending = false) {
  $("#ring-snooze").disabled = snoozeDisabled || actionPending;
  $("#ring-snooze").title = snoozeDisabled ? "Test alarms cannot be snoozed" : "";
  $("#ring-snooze-note").hidden = !snoozeDisabled;
  if (snoozeDisabled) $("#ring-snooze").setAttribute("aria-describedby", "ring-snooze-note");
  else $("#ring-snooze").removeAttribute("aria-describedby");
}

function onAlarmFire(payload) {
  if (payload.occurrenceId != null) {
    // Rust sends increasing u64 IDs as strings. A pending_alarm reply can
    // arrive after a newer event, so equality alone cannot reject stale work.
    const id = String(payload.occurrenceId);
    if (/^\d+$/.test(id)) {
      const occurrence = BigInt(id);
      if (latestAlarmOccurrence !== null && occurrence <= latestAlarmOccurrence) return;
      latestAlarmOccurrence = occurrence;
    }
  }
  // A replacement ring still interrupts the same listening session. Capture
  // it only once, before the alarm's source and volume replace the player's.
  if (!ringing) {
    interruptedPlayback = player.source ? {
      source: { ...player.source },
      position: player.source.kind === "folder" ? player.pendingPosition ?? audio.currentTime : 0,
      volume: player.target,
      paused: player.paused,
      history: [...folderHistory],
    } : null;
  }
  ringing = payload;
  interruptBackupPreview();
  // A native dialog occupies the top layer, above the alarm overlay. Close it
  // before focusing the alarm, and undo the old fade before its sound starts.
  closePowerCountdown(false);
  endSleepFade();
  setSleep(0);
  renderSleepTimer();
  clearInterval(ringWatchdog);
  clearTimeout(autoStopTimer);
  givingUp = false;
  ringActionFailures = 0;
  ringCompletionIntent = null;
  player.backupAttempts = 0;
  // Rust owns the auto-snooze tally across WebView reloads and sends the count
  // with each occurrence. A scheduled or test ring starts with zero there.
  $("#ringcard").classList.remove("silent");

  const overlay = $("#ringing");
  $("#ring-trigger").textContent =
    payload.trigger === "snooze" ? "Snooze ended"
      : payload.trigger === "catchup" ? "Missed alarm"
      : payload.trigger === "test" ? "Alarm test"
      : "Alarm";
  $("#ring-time").textContent = fmtAlarmTime(payload.hour, payload.minute);
  $("#ring-label").textContent = payload.label || "Alarm";
  $("#ring-source").textContent =
    (payload.kind === "station" ? "Station · " : payload.kind === "folder" ? "Your music · " : "") +
    (payload.title || "");
  $("#ring-note").textContent = payload.note || "";
  $("#ring-snooze-mins").textContent = payload.snoozeMins + " min";
  syncRingSnoozeUi(payload.trigger === "test");
  openRingingDialog();
  // Focus Dismiss cleanly after opening the top-layer dialog, including when
  // an incoming occurrence replaces an already-open alarm card.
  $("#ring-dismiss").focus();

  const opts = { volume: payload.volume, fadeSecs: payload.fadeSecs };
  if (payload.kind === "station") {
    play({ kind: "station", url: payload.url, title: payload.title, subtitle: payload.label,
      stationId: payload.stationId, logo: payload.logo, artworkUrls: payload.artworkUrls }, opts);
    // If the stream has not made a sound within twelve seconds, stop
    // waiting for it and ring something that definitely works.
    armRingWatchdog(
      12000,
      "That stream did not start - playing the backup folder.",
      "stream did not start"
    );
  } else if (payload.kind === "folder") {
    // payload.folder is set when the track came from the alarm's own folder.
    // Prefer it: a test ring is deliberately unsaved, so looking the alarm up
    // in stored state would miss and drop the ring to the backup folder.
    const alarm = state.alarms.find((a) => a.id === payload.alarmId);
    const own =
      payload.folder ||
      (alarm && alarm.source && alarm.source.kind === "folder" ? alarm.source.path : null);
    // A note means Rust could not use the alarm's own source and reached for
    // the backup folder; keep pulling from there for the rest of the ring.
    const folder = payload.note || !own ? BACKUP : own;
    // The alarm's own file repeats until somebody answers it. The backup
    // folder does not: it is already the sound of something having gone
    // wrong, and one track of it looping is a worse thing to wake up to than
    // the folder played through.
    play(
      {
        kind: "folder",
        url: convertFileSrc(payload.path),
        path: payload.path,
        title: payload.title,
        subtitle: payload.label,
        folder,
        loop: folder !== BACKUP,
      },
      opts
    );
    armRingWatchdog(
      8000,
      "That track would not play - playing the backup folder.",
      "that track would not play"
    );
  } else {
    // Rust could not resolve any source at all.
    goSilent(payload.note || "no source available");
  }

  if (payload.autoStopMins > 0) {
    const remaining = payload.autoStopRemainingMs ?? payload.autoStopMins * 60000;
    if (remaining > 0) autoStopTimer = setTimeout(giveUp, remaining);
    else autoStopTimer = setTimeout(() => giveUp(Math.max(0, GIVE_UP_FADE_SECS * 1000 + remaining)), 0);
  }
}

/**
 * The give-up timeout has run out. Let the sound recede rather than cutting
 * it dead mid-bar - the last thing a room hears from an alarm nobody
 * answered should not be a click - and then end the ring, or hand it to a snooze.
 */
function giveUp(fadeMs = GIVE_UP_FADE_SECS * 1000) {
  if (!ringing || givingUp) return;
  givingUp = true;
  // On the way out. A fallback track started now would come in at full
  // volume over the fade, and there is nothing left to rescue anyway.
  clearInterval(ringWatchdog);
  ringWatchdog = null;
  // Nothing is making a sound - the silent card, or a source that never
  // started - so there is nothing to let go of.
  if ((!player.playing && !["starting", "playing"].includes(ringing.emergencyTone)) || fadeMs <= 0) {
    endGiveUp();
    return;
  }
  if (["starting", "playing"].includes(ringing.emergencyTone)) {
    const ring = ringing;
    invoke("fade_emergency_tone", { ...emergencyToneArgs(ring), milliseconds: Math.ceil(fadeMs) })
      .catch((error) => {
        if (ringing === ring) say("Could not fade the emergency tone: " + error, "bad");
      });
  } else fadeOut(fadeMs / 1000);
  // The ending is its own timer rather than the fade's callback. Touching the
  // volume knob cancels a fade, and a ring that then never ended would be a
  // good deal worse than one that ends at the volume you just chose.
  autoStopTimer = setTimeout(endGiveUp, fadeMs);
}

/** Should this give-up come back later instead of being the end of it? */
function autoSnoozeDue() {
  if (!ringing) return false;
  if ((ringing.autoSnoozed || 0) >= (ringing.autoSnoozes || 0)) return false;
  // A test ring must not schedule a real one: nobody expects the alarm they
  // auditioned at teatime to go off again ten minutes later.
  return ringing.trigger !== "test";
}

/** The fade is over: end this ring and return to the interrupted playback. */
function endGiveUp() {
  if (!ringing) return;
  clearTimeout(autoStopTimer);
  clearInterval(player.fadeTimer);
  autoStopTimer = player.fadeTimer = null;
  const mins = ringing.autoStopMins;
  if (ringCompletionIntent === "dismiss") {
    dismissRing();
    return;
  }
  if (ringCompletionIntent === "snooze") {
    snoozeRing();
    return;
  }
  if (autoSnoozeDue()) {
    snoozeRing("gave up after " + mins + " min", { resumePrevious: true });
    return;
  }
  say("alarm gave up after " + mins + " minutes");
  dismissRing({ resumePrevious: true });
}

function finishRing(resumePrevious) {
  const previous = resumePrevious ? interruptedPlayback : null;
  interruptedPlayback = null;
  clearInterval(ringWatchdog);
  clearTimeout(autoStopTimer);
  ringWatchdog = autoStopTimer = null;
  givingUp = false;
  ringActionFailures = 0;
  ringCompletionIntent = null;
  closeRingingDialog();
  ringing = null;
  renderSleepTimer();
  if (previous) {
    folderHistory = previous.history;
    play(previous.source, { volume: previous.volume, startTime: previous.position });
    if (previous.paused) pausePlayback();
  } else {
    stopPlayback();
  }
}

const pendingRingActions = new WeakMap();

function beginRingAction(ring, resumePrevious, manualIntent) {
  if (!resumePrevious) {
    interruptedPlayback = null;
    ringCompletionIntent = manualIntent;
  }
  const pending = pendingRingActions.get(ring);
  if (pending) {
    // A manual press cancels listening restoration. After the automatic request
    // returns, Rust also needs that choice to release its hold or snooze budget.
    if (!resumePrevious) {
      pending.resumePrevious = false;
      if (pending.automatic && !pending.overrideStarted) pending.manualIntent = manualIntent;
    }
    return null;
  }
  const action = { resumePrevious, automatic: resumePrevious, manualIntent: null, overrideStarted: false };
  pendingRingActions.set(ring, action);
  return action;
}

function recoverFailedRingAction(ring) {
  if (!givingUp || ringing !== ring) return;
  // A manual request can fail during the fade, before endGiveUp has run.
  // Cancel both old timers so neither can undo the restored sound or take an
  // automatic action after the person's request failed.
  clearInterval(player.fadeTimer);
  clearTimeout(autoStopTimer);
  player.fadeTimer = autoStopTimer = null;
  givingUp = false;
  // The request can fail after the fade has reached zero. Keep the alarm
  // sounding while Rust is unavailable, and let the watchdog rescue a source
  // that stopped producing audio during the quiet request.
  if (["starting", "playing"].includes(ring.emergencyTone)) {
    invoke("set_emergency_tone_volume", { ...emergencyToneArgs(ring), volume: ring.volume })
      .catch((error) => {
        if (ringing === ring) say("Could not restore the emergency tone volume: " + error, "bad");
      });
  } else if (player.playing && player.source) {
    audio.volume = ring.volume;
    player.lastProgress = Date.now();
    armRingWatchdog(
      player.source.kind === "station" ? 12000 : 8000,
      "That source stopped during the alarm - playing the backup folder.",
      "alarm source stopped"
    );
  }
  // Retry the requested completion after a quiet interval. A manual press
  // retains its command in ringCompletionIntent and has already cancelled
  // listening restoration. Stop after three failures so IPC cannot loop.
  ringActionFailures++;
  if (ringActionFailures < MAX_RING_ACTION_FAILURES) {
    autoStopTimer = setTimeout(giveUp, RING_ACTION_RETRY_MS);
  }
}

async function invokeRingAction(ring, intent, automatic) {
  const args = { alarmId: ring.alarmId, automatic };
  if (ring.occurrenceId != null) args.occurrenceId = String(ring.occurrenceId);
  if (intent === "snooze") {
    await invoke("snooze_alarm", { ...args, minutes: ring.snoozeMins });
  } else if (ring.alarmId) {
    if (ring.trigger === "test") await invoke("dismiss_test_alarm", { alarmId: ring.alarmId, occurrenceId: String(ring.occurrenceId ?? "") });
    else await invoke("dismiss_alarm", args);
  }
}

async function completeRingAction(ring, action, intent, why) {
  let attempted = intent;
  try {
    await invokeRingAction(ring, intent, action.automatic);
    // A person can answer while an automatic IPC request is in flight. Confirm
    // that choice for the same occurrence, even when both actions have the same
    // name, before closing the card.
    if (ringing === ring && action.automatic && action.manualIntent) {
      // Once the manual command reaches Rust it is final for this occurrence.
      // Later clicks cannot issue another competing override.
      action.overrideStarted = true;
      attempted = action.manualIntent;
      await invokeRingAction(ring, attempted, false);
      intent = attempted;
    }
    if (ringing !== ring) return;
    finishRing(action.resumePrevious);
    if (intent === "snooze") {
      say((why && action.automatic && !action.manualIntent ? why + " - " : "") +
        "snoozed for " + ring.snoozeMins + " minutes", "good");
    }
    refreshNextAlarm();
    refreshPowerStatus();
  } catch (e) {
    if (ringing !== ring) return;
    recoverFailedRingAction(ring);
    const verb = attempted === "snooze" ? "snooze" : "dismiss";
    $("#ring-note").textContent = "Could not " + verb + " the alarm: " + e +
      (verb === "snooze" ? ". Try again or dismiss it." : ". Try again.");
    say("could not " + verb + " the alarm: " + e, "bad");
  } finally {
    pendingRingActions.delete(ring);
  }
}

async function dismissRing({ resumePrevious = false } = {}) {
  if (IS_ANDROID) return androidRingAction("dismiss_alarm");
  const ring = ringing;
  if (!ring) return;
  const action = beginRingAction(ring, resumePrevious, "dismiss");
  if (action) await completeRingAction(ring, action, "dismiss");
}

/** `why` is set when the alarm snoozed itself rather than being asked to. */
async function snoozeRing(why, { resumePrevious = false } = {}) {
  if (IS_ANDROID) return androidRingAction("snooze_alarm");
  const ring = ringing;
  if (!ring || ring.trigger === "test") return;
  const action = beginRingAction(ring, resumePrevious, "snooze");
  if (action) await completeRingAction(ring, action, "snooze", why);
}

let nextAlarmRequest = 0;

function alarmDateLabel(when) {
  if (!when) return "Scheduled time";
  const stamp = Date.UTC(when.year, when.month - 1, when.day);
  const today = clockNow && Date.UTC(clockNow.year, clockNow.month - 1, clockNow.day);
  if (today != null && stamp === today) return "Today";
  if (today != null && stamp - today === 86400000) return "Tomorrow";
  return new Date(stamp).toLocaleDateString(undefined, { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
}

async function refreshNextAlarm() {
  refreshAlarmOccurrences();
  const request = ++nextAlarmRequest;
  let next = null;
  let scheduleError = null;
  try {
    if (IS_ANDROID && (androidAlarmReadError || androidAlarmSnapshot?.error))
      throw new Error(androidAlarmReadError || androidAlarmSnapshot.error);
    next = IS_ANDROID ? androidAlarmSnapshot?.next : await invoke("next_alarm");
    if (IS_ANDROID && next) next = { ...next, inSecs: Math.max(0, (next.atMs - Date.now()) / 1000) };
  } catch (error) { scheduleError = String(error); }
  if (request !== nextAlarmRequest) return;
  const bar = $("#status-next");
  if (!next) {
    bar.textContent = scheduleError ? "Next alarm unavailable" : "";
    return;
  }
  let when = null;
  try {
    when = await invoke("local_time", { atMs: next.atMs });
  } catch { /* the countdown remains useful without a wall-time reading */ }
  if (request !== nextAlarmRequest) return;
  const label = next.label ? next.label + " · " : "";
  const text = `${next.snoozed ? "Snoozed" : "Next"} ${label}${when ? fmtClock(when, false) + " · " : ""}in ${fmtDuration(next.inSecs)}`;
  bar.textContent = text;
}

// ----------------------------------------------------------- rendering ---

let stationFavoritesOnly = false;
let stationRecentOnly = false;
let recentStepOrder = null;
let stationMovePending = false;
let stationDrag = null;
let stationDragClickBlocked = false;
let historyRecordedSource = null;
let historyRetryAt = null;
const recentStationSaves = new Set();
const stationFavoriteSaves = new Set();
let androidQuickAccessKey = "";

function recentStations() {
  return Array.isArray(state.settings.recentStations) ? state.settings.recentStations : [];
}

function matchRecentStation(stations, id, stream) {
  return stations.find(station => station.id === id) ||
    stations.find(station => station.recentId && station.recentId === id) ||
    stations.find(station => station.url === stream.url) ||
    stations.find(station => sameStream(station.url, stream.url)) ||
    stations.find(station => sameSavedStream(station, stream));
}

function resolveRecentStation(recent) {
  return matchRecentStation(state.stations, recent.id, recent) || recent;
}

function currentRecentStations() {
  const savedIds = new Set(state.stations.map(station => station.id));
  const current = [];
  for (const recent of recentStations()) {
    const station = resolveRecentStation(recent);
    // Keep separately saved entries selectable when the directory links them
    // as aliases. Exact duplicate URLs still share one place in the view.
    if (!current.some(item => item.id === station.id || item.url === station.url ||
        ((!savedIds.has(item.id) || !savedIds.has(station.id)) && sameSavedStream(item, station)))) {
      current.push(station);
    }
  }
  return current;
}

function playingRecentStation(recent) {
  const source = player.source;
  if (source?.kind !== "station") return null;
  const saved = matchRecentStation(state.stations, source.stationId, source);
  if (!saved) return matchRecentStation(recent, source.stationId, source);
  return recent.find(station => station.id === saved.id) ||
    recent.find(station => station.url === saved.url);
}

function renderAndroidQuickAccess() {
  if (!IS_ANDROID) return;
  const entries = [];
  const add = (station, label) => {
    if (!station?.url || entries.some(entry => sameStream(entry.station.url, station.url))) return;
    entries.push({ station, label });
  };
  const recent = currentRecentStations();
  recent.slice(0, 4).forEach(station => add(station, "Recent"));
  state.stations.filter(station => station.favorite).forEach(station => {
    if (entries.length < 6) add(station, "Favourite");
  });
  recent.forEach(station => { if (entries.length < 6) add(station, "Recent"); });

  const key = JSON.stringify(entries.map(({ station, label }) => [
    station.id, station.url, station.name, station.hls, station.logo, station.tag, label,
  ]));
  if (key === androidQuickAccessKey) return;
  androidQuickAccessKey = key;
  const list = $("#android-quick-list");
  const focusedUrl = document.activeElement?.closest(".android-quick-item")?.dataset.url;
  releaseStationThumbnails(list);
  list.replaceChildren();
  $("#android-quick-access").hidden = false;
  $("#android-quick-empty").hidden = !!entries.length;
  for (const { station, label } of entries) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "android-quick-item";
    button.dataset.url = station.url;
    button.setAttribute("aria-label", `Play ${station.name}`);
    const mark = document.createElement("span");
    mark.className = "android-quick-mark";
    mark.setAttribute("aria-hidden", "true");
    stationThumbnail(mark, station, Array.from(station.name || "♫")[0]);
    const copy = document.createElement("span");
    copy.className = "android-quick-copy";
    const name = document.createElement("strong");
    name.textContent = station.name;
    const detail = document.createElement("small");
    detail.textContent = label;
    copy.append(name, detail);
    button.append(mark, copy);
    button.addEventListener("click", () => playStation(station));
    list.append(button);
  }
  if (focusedUrl) (Array.from(list.children).find(button => button.dataset.url === focusedUrl) ||
    $("#android-quick-title")).focus({ preventScroll: true });
}

function rememberPlayedStation() {
  if (setupRestorePending || configLoadError) return;
  const source = player.source;
  if (ringing || source?.kind !== "station" || !/^https?:\/\//i.test(source.url || "")) return;
  const retry = historyRecordedSource === source;
  if (retry && (historyRetryAt === null || performance.now() < historyRetryAt)) return;
  historyRecordedSource = source;
  historyRetryAt = null;
  const previous = recentStations();
  const saved = matchRecentStation(state.stations, source.stationId, source);
  const unsaved = saved ? [] : previous.filter(station => !stationById(resolveRecentStation(station).id));
  const old = matchRecentStation(unsaved, source.stationId, source);
  const entry = saved ? { ...saved } : {
    id: old?.id || source.stationId || newId(), name: source.title || "Live radio", url: source.url,
    tag: source.tag || old?.tag || "", logo: source.logo || old?.logo || "", favorite: false,
    artworkUrls: stationArtworkUrls(source.artworkUrls, old?.artworkUrls),
    directoryStreamId: source.directoryStreamId || old?.directoryStreamId,
  };
  if (IS_WINDOWS_DESKTOP) {
    const directoryUuids = directoryUuidsOf(entry, source, old);
    if (directoryUuids.length) entry.directoryUuids = directoryUuids;
  }
  source.recentEntryId = entry.id;
  const history = [entry, ...previous.filter(station => {
    const known = resolveRecentStation(station);
    if (known.id === entry.id) return false;
    if (stationById(known.id)) return true;
    return !sameSavedStream(station, entry) && !sameSavedStream(station, source);
  })].slice(0, 20);
  if (!retry && JSON.stringify(history) === JSON.stringify(previous)) return;
  state.settings.recentStations = history;
  saveSettings(null, "recentStations");
  renderStations();
}

async function saveRecentStation(station) {
  if (recentStationSaves.has(station.id)) return;
  // A settings write already in flight can still contain the old history ID.
  // Keep the link with the station, where it saves atomically with the new ID.
  const saved = { ...station, id: newId(), recentId: station.id, favorite: false };
  // Older Browse previews put the entire directory tag list into history.
  if (Array.from(saved.tag || "").length > 24) saved.tag = stationTag(saved.tag.split(",")[0]);
  const source = player.source;
  const details = matchRecentStation(browseResults, null, station) ||
    (source?.kind === "station" && sameSavedStream(station, source) ? source : null);
  if (details?.directoryStreamId?.startsWith("v2:")) saved.directoryStreamId = details.directoryStreamId;
  if (IS_WINDOWS_DESKTOP) {
    const directoryUuids = directoryUuidsOf(saved, details);
    if (directoryUuids.length) saved.directoryUuids = directoryUuids;
  }
  const extraStationMatch = details ? { ...details, url: station.url, aliases: browseAddresses(details) } : saved;
  const lookup = stationArtworkLookup(station);
  recentStationSaves.add(station.id);
  renderStations();
  try {
    await saveStations({
      extraStation: saved, extraStationMatch,
      artworkUrlForAdd: () => recentStations().find(item => item.id === station.id && item.url === station.url)?.logo
        || knownStationArtwork(lookup)?.url,
      onSuccess: (added) => say(added ? saved.name + " added to your stations" : "Already in your stations", "good"),
    });
  } finally {
    recentStationSaves.delete(station.id);
    renderStations();
    refreshBrowseIndicators();
  }
}

function resetStationFilters() {
  $("#station-filter").value = "";
  stationFavoritesOnly = false;
  stationRecentOnly = false;
  renderStations();
  if (!IS_ANDROID) $("#station-filter").focus();
}

function canReorderStations() {
  return !IS_ANDROID && !stationRecentOnly && $("#station-sort").value !== "name" &&
    visibleStations.length > 1 && !stationMovePending && !setupRestorePending;
}

async function moveStation(id, targetId, after = false) {
  if (!canReorderStations() || id === targetId) return;
  stationMovePending = true;
  renderStations();
  try {
    if (await saveStations({ move: { id, targetId, after } })) {
      const index = state.stations.findIndex(station => station.id === id);
      say(`${state.stations[index]?.name || "Station"} moved to position ${index + 1}.`, "good");
    }
  } finally {
    stationMovePending = false;
    renderStations();
    const row = Array.from($("#station-list").children).find(item => item.dataset.id === id);
    if (!ringing && (document.activeElement === document.body ||
        document.activeElement?.closest(".station-row")?.dataset.id === id)) {
      row?.querySelector(".station-play")?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: "nearest" });
    }
  }
}

function clearStationDrag() {
  const drag = stationDrag;
  stationDrag = null;
  if (!drag) return;
  if (drag.rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(drag.rafId);
  const list = $("#station-list");
  if (list.hasPointerCapture(drag.pointerId)) list.releasePointerCapture(drag.pointerId);
  list.classList.remove("reordering");
  for (const row of list.children) {
    row.classList.remove("station-dragging", "station-drop-before", "station-drop-after");
  }
  if (drag.active) {
    // A completed or cancelled drag must not turn the release into Listen.
    stationDragClickBlocked = true;
  }
}

function updateStationDrop() {
  const drag = stationDrag;
  if (!drag?.active) return;
  const list = $("#station-list");
  const bounds = list.getBoundingClientRect();
  drag.targetId = null;
  for (const row of list.children) row.classList.remove("station-drop-before", "station-drop-after");
  if (drag.x < bounds.left || drag.x > bounds.right || drag.y < bounds.top || drag.y > bounds.bottom) return;
  const rows = Array.from(list.children).filter(row => row.dataset.id);
  const row = rows.find(row => drag.y < row.getBoundingClientRect().bottom) || rows.at(-1);
  if (!row || row.dataset.id === drag.id) return;
  const rect = row.getBoundingClientRect();
  drag.targetId = row.dataset.id;
  drag.after = drag.y >= rect.top + rect.height / 2;
  row.classList.add(drag.after ? "station-drop-after" : "station-drop-before");
}

function wireStationDragging() {
  const list = $("#station-list");
  list.addEventListener("pointerdown", event => {
    stationDragClickBlocked = false;
    if (event.pointerType !== "mouse" || event.button !== 0 || !canReorderStations()) return;
    if (event.target.closest(".star, .station-edit, .station-save-recent")) return;
    const row = event.target.closest(".station-row");
    if (!row) return;
    clearStationDrag();
    stationDrag = { id: row.dataset.id, pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false };
  });
  list.addEventListener("pointermove", event => {
    const drag = stationDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!(event.buttons & 1) || !canReorderStations()) { clearStationDrag(); return; }
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.active) {
      if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 6) return;
      drag.active = true;
      list.setPointerCapture(event.pointerId);
      list.classList.add("reordering");
      Array.from(list.children).find(row => row.dataset.id === drag.id)?.classList.add("station-dragging");
      if (typeof requestAnimationFrame === "function") {
        let lastAt = 0;
        const tickScroll = (now) => {
          if (stationDrag !== drag || !drag.active) return;
          const dt = lastAt ? Math.min(48, now - lastAt) / 16 : 1;
          lastAt = now;
          const bounds = list.getBoundingClientRect();
          if (drag.x >= bounds.left && drag.x <= bounds.right && drag.y >= bounds.top && drag.y <= bounds.bottom) {
            const edge = Math.min(40, bounds.height / 4);
            const speed = drag.y < bounds.top + edge ? -Math.ceil((bounds.top + edge - drag.y) / 4)
              : drag.y > bounds.bottom - edge ? Math.ceil((drag.y - bounds.bottom + edge) / 4) : 0;
            if (speed) { list.scrollTop += speed * dt; updateStationDrop(); }
          }
          drag.rafId = requestAnimationFrame(tickScroll);
        };
        drag.rafId = requestAnimationFrame(tickScroll);
      }
    }
    event.preventDefault();
    updateStationDrop();
  });
  list.addEventListener("pointerup", event => {
    const drag = stationDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    updateStationDrop();
    clearStationDrag();
    if (drag.active && drag.targetId) {
      event.preventDefault();
      moveStation(drag.id, drag.targetId, drag.after);
    }
  });
  list.addEventListener("pointercancel", event => {
    if (stationDrag && event.pointerId === stationDrag.pointerId) clearStationDrag();
  });
  list.addEventListener("lostpointercapture", event => {
    if (stationDrag && event.pointerId === stationDrag.pointerId) clearStationDrag();
  });
  list.addEventListener("dragstart", event => { if (stationDrag) event.preventDefault(); });
  list.addEventListener("click", event => {
    if (!stationDragClickBlocked || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && stationDrag) {
      event.preventDefault();
      clearStationDrag();
    }
  });
  window.addEventListener("blur", clearStationDrag);
  // A click released outside the list can end before pointer capture starts.
  document.addEventListener("pointerup", event => {
    if (stationDrag && !stationDrag.active && event.pointerId === stationDrag.pointerId) clearStationDrag();
  });
}

function refreshStationIndicators() {
  const activeId = stationRecentOnly ? playingRecentStation(visibleStations)?.id : player.source?.stationId;
  Array.from($("#station-list").children).forEach((row) => {
    const selected = !!activeId && activeId === row.dataset.id;
    row.classList.toggle("on", selected);
    const button = row.querySelector(".station-play");
    if (selected) button?.setAttribute("aria-current", "true");
    else button?.removeAttribute("aria-current");
  });
}

function renderStations() {
  alarmReadiness.invalidate();
  clearStationDrag();
  renderAndroidQuickAccess();
  const q = $("#station-filter").value.trim().toLowerCase();
  if (!stationRecentOnly || recentStepOrder?.query !== q) recentStepOrder = null;
  const list = $("#station-list");
  const scrollTop = list.scrollTop;
  const focused = document.activeElement;
  const focusedRow = focused?.closest(".station-row");
  const focusedId = focusedRow?.dataset.id;
  const focusedAction = focused?.classList.contains("star") ? ".star"
    : focused?.classList.contains("station-save-recent") ? ".station-save-recent"
    : focused?.classList.contains("station-edit") ? ".station-edit" : ".station-play";
  const collection = stationRecentOnly ? currentRecentStations() : state.stations;
  visibleStations = collection.filter(
    (s) => (!stationFavoritesOnly || s.favorite) &&
      (!q || s.name.toLowerCase().includes(q) || (s.tag || "").toLowerCase().includes(q))
  );
  if (!stationRecentOnly && (IS_ANDROID || $("#station-sort").value === "name")) {
    visibleStations.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  }
  const filtered = !!q || stationFavoritesOnly;
  $("#station-sort").hidden = IS_ANDROID || stationRecentOnly;
  list.setAttribute("aria-busy", String(stationMovePending));
  $("#station-list").setAttribute("aria-label", stationRecentOnly ? "Recently played stations" : "Saved stations");
  $("#station-all-count").textContent = state.stations.length;
  $("#station-favorites-count").textContent = state.stations.filter((station) => station.favorite).length;
  for (const [selector, active] of [["#station-all", !stationFavoritesOnly && !stationRecentOnly], ["#station-favorites", stationFavoritesOnly], ["#station-recent", stationRecentOnly]]) {
    $(selector).classList.toggle("on", active);
    $(selector).setAttribute("aria-pressed", String(active));
  }
  $("#station-count").textContent = stationRecentOnly ? `${visibleStations.length} recently played · newest first`
    : filtered
    ? `${visibleStations.length} of ${state.stations.length} stations`
    : `${state.stations.length} saved station${state.stations.length === 1 ? "" : "s"}`;
  $("#station-reset").hidden = !filtered;
  if (IS_WINDOWS_DESKTOP) releaseStationThumbnails(list);
  list.replaceChildren();

  if (!visibleStations.length) {
    const li = document.createElement("li");
    li.className = "empty station-empty";
    const title = document.createElement("b");
    title.textContent = stationRecentOnly ? q ? "No matching stations" : "Your listening starts here" : !state.stations.length ? "Make yourself at home"
      : q ? "No matching stations" : "Your favourites go here";
    const hint = document.createElement("p");
    hint.textContent = stationRecentOnly ? q ? "Try another name or tag." : "Stations you play appear here, including discoveries from Browse."
      : !state.stations.length ? "Discover a station you love, or add a stream link."
      : q ? "Try another name or tag, or clear your filters."
      : "Use the star beside a station to keep it close.";
    const action = document.createElement("button");
    action.type = "button";
    action.className = "gel station-empty-action";
    action.textContent = !state.stations.length ? "Discover stations" : q ? "Clear filters" : "Show all stations";
    action.addEventListener("click", () => {
      if (state.stations.length) resetStationFilters();
      else {
        $("#tab-browse").click();
        if (!IS_ANDROID) $("#browse-query").focus();
      }
    });
    li.append(title, hint, action);
    list.append(li);
    if (focusedId) $(stationFavoritesOnly ? "#station-favorites" : "#station-filter").focus();
    return;
  }

  visibleStations.forEach((station) => {
    const li = document.createElement("li");
    li.className = "row station-row";
    li.dataset.id = station.id;
    li.dataset.url = station.url;

    const playButton = document.createElement("button");
    playButton.type = "button";
    playButton.className = "station-play";
    playButton.setAttribute("aria-label", `Listen to ${station.name}`);
    const mark = document.createElement("span");
    mark.className = "station-mark";
    mark.setAttribute("aria-hidden", "true");
    if (IS_WINDOWS_DESKTOP) {
      const recoverArtwork = !!(station.logo || station.artworkUrls?.length ||
        station.directoryStreamId || directoryUuidsOf(station).length);
      stationThumbnail(mark, station, "▶", { recoverArtwork });
    } else mark.textContent = "▶";

    const name = document.createElement("span");
    name.className = "name";
    const b = document.createElement("b");
    b.textContent = station.name;
    b.title = station.name;
    const small = document.createElement("small");
    small.textContent = station.tag || "Internet radio";
    small.title = small.textContent;
    name.append(b, small);
    playButton.append(mark, name);
    playButton.addEventListener("click", (e) => {
      e.stopPropagation();
      playStation(station);
    });
    if (canReorderStations()) {
      li.classList.add("reorderable");
      playButton.title = "Drag to reorder · Alt + Up/Down";
      playButton.setAttribute("aria-describedby", "station-order-hint");
      playButton.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
      playButton.addEventListener("keydown", event => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === "ArrowUp" ? -1 : 1;
        const index = visibleStations.findIndex(item => item.id === station.id);
        const target = visibleStations[index + direction];
        if (target) return moveStation(station.id, target.id, direction > 0);
      });
    }
    li.append(playButton);

    const star = document.createElement("button");
    star.type = "button";
    star.className = "icon star" + (station.favorite ? " on" : "");
    star.textContent = station.favorite ? "★" : "☆";
    star.title = station.favorite ? "Remove from favourites" : "Add to favourites";
    star.setAttribute("aria-label", `${star.title}: ${station.name}`);
    star.setAttribute("aria-pressed", String(!!station.favorite));
    star.disabled = stationFavoriteSaves.has(station.id);
    star.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (stationFavoriteSaves.has(station.id)) return;
      stationFavoriteSaves.add(station.id);
      star.disabled = true;
      try {
        await saveStations({ patch: { id: station.id, changes: { favorite: !station.favorite } } });
      } finally {
        stationFavoriteSaves.delete(station.id);
        renderStations();
      }
    });

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "icon station-edit";
    edit.textContent = "✎";
    edit.title = "Edit station";
    edit.setAttribute("aria-label", `Edit ${station.name}`);
    edit.addEventListener("click", (e) => {
      e.stopPropagation();
      openStationEditor(station);
    });

    if (stationRecentOnly && !state.stations.some(saved => saved.id === station.id)) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "gel station-save-recent";
      add.textContent = recentStationSaves.has(station.id) ? "Saving…" : "+ Save";
      add.disabled = recentStationSaves.has(station.id);
      add.setAttribute("aria-label", `Save ${station.name} to your stations`);
      add.addEventListener("click", (event) => { event.stopPropagation(); saveRecentStation(station); });
      li.append(add);
    } else li.append(star, edit);
    li.addEventListener("click", () => playStation(station));
    list.append(li);
  });
  refreshStationIndicators();
  if (focusedId) {
    const row = Array.from(list.children).find((entry) => entry.dataset.id === focusedId);
    (row?.querySelector(focusedAction) || $(stationFavoritesOnly ? "#station-favorites" : "#station-filter")).focus();
  }
  list.scrollTop = scrollTop;
}

function daysLabel(days) {
  if (!days || !days.length) return "Once";
  if (days.length === 7) return "Every day";
  const weekdays = [0, 1, 2, 3, 4];
  if (days.length === 5 && weekdays.every((d) => days.includes(d))) return "Weekdays";
  if (days.length === 2 && days.includes(5) && days.includes(6)) return "Weekends";
  return DAY_NAMES.filter((_, i) => days.includes(i)).join(", ");
}

function sourceLabel(source) {
  if (!source) return "";
  if (source.kind === "station") {
    const st = stationById(source.stationId);
    return st ? st.name : "missing station";
  }
  if (source.kind === "folder") {
    const parts = source.path.replace(/[\\/]+$/, "").split(/[\\/]/);
    return "shuffle · " + (parts[parts.length - 1] || source.path);
  }
  return "";
}

let alarmOccurrences = new Map();
let alarmOccurrencesKey = null;
let alarmOccurrencesRequest = 0;
let alarmOccurrencesError = false;
let alarmSkipPending = null;
let alarmSavePending = 0;
let alarmDeletePending = null;
let alarmStateRequest = 0;
// After a successful write, an unavailable readback must not let a stale list
// revive a deleted or disabled alarm in the next save.
let alarmReadbackPending = false;

async function refreshDesktopAlarms() {
  const request = ++alarmStateRequest;
  const snapshot = await invoke("get_state");
  if (request !== alarmStateRequest) return;
  if (!Array.isArray(snapshot?.alarms)) throw new Error("Alarm state is unavailable");
  state.alarms = snapshot.alarms;
  alarmReadbackPending = false;
  renderAlarms();
}

function alarmScheduleKey() {
  return JSON.stringify(state.alarms.map(({ id, hour, minute, days, enabled, skipDate }) =>
    [id, hour, minute, days, enabled, skipDate || null]));
}

async function refreshAlarmOccurrences() {
  const request = ++alarmOccurrencesRequest;
  const key = alarmScheduleKey();
  try {
    const occurrences = IS_ANDROID ? androidAlarmSnapshot?.occurrences : await invoke("alarm_occurrences");
    if (!Array.isArray(occurrences)) throw new Error("Schedule unavailable");
    const times = new Map();
    for (const occurrence of occurrences) {
      for (const at of [occurrence.nextAtMs, occurrence.skippedAtMs]) {
        if (at != null && !times.has(at)) times.set(at, invoke("local_time", { atMs: at }));
      }
    }
    await Promise.all([...times].map(async ([at, result]) => times.set(at, await result)));
    if (request !== alarmOccurrencesRequest || key !== alarmScheduleKey()) return;
    alarmOccurrences = new Map(occurrences.map(occurrence => [occurrence.alarmId, {
      ...occurrence, nextWhen: times.get(occurrence.nextAtMs), skippedWhen: times.get(occurrence.skippedAtMs),
    }]));
    alarmOccurrencesKey = key;
    alarmOccurrencesError = false;
  } catch {
    if (request !== alarmOccurrencesRequest || key !== alarmScheduleKey()) return;
    alarmOccurrencesKey = null;
    alarmOccurrencesError = true;
  }
  renderAlarms();
}

function alarmOccurrenceLabel(when) {
  return when ? `${alarmDateLabel(when)} at ${fmtClock(when, false)}` : "Scheduled time";
}

async function changeAlarmSkip(id, skip, expectedAtMs) {
  if (alarmSkipPending || alarmSavePending || alarmDeletePending || !Number.isFinite(expectedAtMs)) return;
  const restoreFocus = document.activeElement?.classList.contains("alarm-skip");
  alarmSkipPending = id;
  ++alarmOccurrencesRequest;
  renderAlarms();
  try {
    if (IS_ANDROID) await writeAndroidAlarms("skip_alarm", { id, skip, expectedAtMs });
    else state.alarms = await invoke("skip_alarm", { id, skip, expectedAtMs });
    say(skip ? "Next scheduled ring skipped. The repeating schedule stays on." : "Skipped alarm restored.", "good");
  } catch (error) {
    say("Could not change the skip: " + String(error), "bad", true);
    // A stale click can mean the alarm changed or already rang. Reconcile
    // with its owner without pretending that the requested change succeeded.
    if (IS_ANDROID) await refreshAndroidAlarms();
    else {
      try { state.alarms = (await invoke("get_state")).alarms; } catch { /* retain the last confirmed state */ }
    }
  } finally {
    alarmSkipPending = null;
    await refreshAlarmOccurrences();
    if (restoreFocus && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
      Array.from($("#alarm-list").children).find(row => row.dataset.id === id)
        ?.querySelector(".alarm-skip")?.focus({ preventScroll: true });
    }
    refreshNextAlarm();
    if (!IS_ANDROID) refreshPowerStatus();
  }
}

let pendingAlarmFocus = null;

function renderAlarms() {
  alarmReadiness.invalidate();
  const list = $("#alarm-list");
  const scrollTop = list.scrollTop;
  const focused = document.activeElement;
  const focusedRow = focused?.closest?.(".alarm-card");
  const focusedId = focusedRow?.dataset.id;
  const focusedAction = focused?.classList.contains("alarm-skip") ? ".alarm-skip"
    : focused?.classList.contains("alarm-duplicate") ? ".alarm-duplicate"
    : focused?.classList.contains("alarm-delete") ? ".alarm-delete"
    : focused?.classList.contains("sw") ? ".sw" : ".alarm-card-main";
  if (focused && focused !== document.body && !focusedRow) pendingAlarmFocus = null;
  list.replaceChildren();
  const sorted = sortCopy(state.alarms, (a, b) => a.hour - b.hour || a.minute - b.minute);
  $("#btn-add-alarm").hidden = IS_ANDROID && !sorted.length;

  if (!sorted.length) {
    const li = document.createElement("li");
    li.className = "alarm-empty";
    const clock = document.createElement("span");
    clock.className = "alarm-empty-clock";
    clock.setAttribute("aria-hidden", "true");
    const title = document.createElement("h3");
    title.textContent = "Make time for a good morning";
    const note = document.createElement("p");
    note.textContent = "Wake up to your favourite station or music from a folder. Set a daily routine or a one-time alarm.";
    const add = document.createElement("button");
    add.type = "button";
    add.className = "gel primary alarm-empty-create";
    add.textContent = "Create an alarm";
    add.addEventListener("click", () => openAlarmEditor(null));
    li.append(clock, title, note, add);
    list.append(li);
    return;
  }

  sorted.forEach((alarm) => {
    const li = document.createElement("li");
    li.className = "alarm-card" + (alarm.enabled ? "" : " off");
    li.dataset.id = alarm.id;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "alarm-card-main";
    edit.dataset.alarmId = alarm.id;
    edit.disabled = !!alarmSkipPending || !!alarmSavePending || !!alarmDeletePending || setupRestorePending;
    edit.setAttribute("aria-label", `Edit ${alarm.label || "alarm"} at ${fmtAlarmTime(alarm.hour, alarm.minute)}, ${daysLabel(alarm.days)}, ${sourceLabel(alarm.source)}, ${alarm.enabled ? "on" : "off"}`);
    edit.addEventListener("click", () => openAlarmEditor(alarm));

    const when = document.createElement("span");
    when.className = "when";
    when.textContent = fmtAlarmTime(alarm.hour, alarm.minute);

    const name = document.createElement("span");
    name.className = "alarm-card-name";
    name.textContent = alarm.label || "Alarm";
    const days = document.createElement("span");
    days.className = "alarm-card-schedule";
    days.textContent = daysLabel(alarm.days);
    const source = document.createElement("span");
    source.className = "alarm-card-source";
    source.textContent = sourceLabel(alarm.source);
    source.title = source.textContent;
    edit.append(when, name, days, source);

    const toggle = document.createElement("div");
    toggle.className = "alarm-card-toggle";
    const status = document.createElement("span");
    status.className = "alarm-card-status";
    status.textContent = alarm.enabled ? "On" : "Off";
    const sw = document.createElement("input");
    sw.type = "checkbox";
    sw.setAttribute("switch", "");
    sw.setAttribute("role", "switch");
    sw.className = "sw";
    sw.checked = !!alarm.enabled;
    sw.disabled = !!alarmSkipPending || !!alarmSavePending || !!alarmDeletePending || setupRestorePending;
    sw.setAttribute("aria-label", `${alarm.label || "Alarm"} at ${fmtAlarmTime(alarm.hour, alarm.minute)}`);
    sw.addEventListener("change", async (e) => {
      e.stopPropagation();
      if (alarmSkipPending || alarmSavePending || alarmDeletePending || setupRestorePending) {
        sw.checked = !!alarm.enabled;
        return;
      }
      if (document.activeElement === sw) pendingAlarmFocus = { id: alarm.id, action: ".sw" };
      const nextEnabled = !!sw.checked;
      const alarms = state.alarms.map((item) =>
        item.id === alarm.id ? { ...item, enabled: nextEnabled } : item);
      const saving = saveAlarms(alarms);
      renderAlarms();
      if (!(await saving)) sw.checked = !!alarm.enabled;
    });

    toggle.append(status, sw);
    li.append(edit, toggle);
    const footer = document.createElement("div");
    footer.className = "alarm-card-next";
    const tools = document.createElement("div");
    tools.className = "alarm-card-tools";
    if (!IS_ANDROID) {
      const duplicate = document.createElement("button");
      duplicate.type = "button";
      duplicate.className = "gel alarm-duplicate";
      duplicate.textContent = "Duplicate";
      duplicate.disabled = !!alarmSkipPending || !!alarmSavePending || !!alarmDeletePending || setupRestorePending;
      duplicate.setAttribute("aria-label", `Duplicate ${alarm.label || "alarm"} at ${fmtAlarmTime(alarm.hour, alarm.minute)}`);
      duplicate.title = "Create an editable copy";
      duplicate.addEventListener("click", () => openAlarmEditor(alarm, { copy: true }));
      tools.append(duplicate);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "gel danger alarm-delete";
    remove.textContent = alarmDeletePending === alarm.id ? "Deleting…" : "Delete";
    remove.disabled = !!alarmSkipPending || !!alarmSavePending || !!alarmDeletePending || alarmEditorSaving || setupRestorePending;
    remove.setAttribute("aria-label", `Delete ${alarm.label || "alarm"} at ${fmtAlarmTime(alarm.hour, alarm.minute)}`);
    remove.addEventListener("click", async () => {
      if (alarmSkipPending || alarmSavePending || alarmDeletePending || alarmEditorSaving || setupRestorePending ||
          !state.alarms.some(item => item.id === alarm.id)) return;
      pendingAlarmFocus = null;
      const index = sorted.findIndex(item => item.id === alarm.id);
      const restoreFocus = document.activeElement === remove;
      alarmDeletePending = alarm.id;
      const saving = saveAlarms(state.alarms.filter(item => item.id !== alarm.id));
      renderAlarms();
      let saved;
      try { saved = await saving; }
      finally {
        alarmDeletePending = null;
        renderAlarms();
      }
      const active = document.activeElement;
      const focusStillHere = active === document.body || active === remove ||
        (active?.classList.contains("alarm-delete") && active.closest(".alarm-card")?.dataset.id === alarm.id);
      if (restoreFocus && focusStillHere && !ringing && $("#pane-alarms").classList.contains("on") &&
          !$("#pane-alarms").classList.contains("editing")) {
        const focusId = saved ? sorted[index + 1]?.id || sorted[index - 1]?.id : alarm.id;
        const focusRow = Array.from(list.children).find(item => item.dataset.id === focusId);
        (focusRow?.querySelector(saved ? ".alarm-card-main" : ".alarm-delete") ||
          list.querySelector(".alarm-card-main") ||
          (IS_ANDROID ? list.querySelector(".alarm-empty-create") : null) ||
          $("#btn-add-alarm")).focus({ preventScroll: true });
      }
      if (saved) say("alarm deleted", "good");
    });
    tools.append(remove);
    if (alarm.enabled && alarm.days?.length) {
      const occurrence = alarmOccurrencesKey === alarmScheduleKey() ? alarmOccurrences.get(alarm.id) : null;
      const skipped = occurrence?.skippedAtMs != null;
      footer.className = "alarm-card-next" + (skipped ? " skipped" : "");
      const detail = document.createElement("span");
      detail.className = "alarm-occurrence";
      const next = occurrence?.nextAtMs != null ? `Next: ${alarmOccurrenceLabel(occurrence.nextWhen)}` : "No upcoming ring";
      if (skipped) {
        const skippedLine = document.createElement("b");
        skippedLine.textContent = `Skipping ${alarmOccurrenceLabel(occurrence.skippedWhen)}`;
        const following = document.createElement("span");
        following.textContent = next;
        detail.append(skippedLine, following);
      } else detail.textContent = occurrence ? next : alarmOccurrencesError ? "Schedule unavailable" : "Checking schedule…";
      const action = document.createElement("button");
      action.type = "button";
      action.className = "gel alarm-skip";
      const retry = !occurrence && alarmOccurrencesError;
      action.textContent = alarmSkipPending === alarm.id ? "Saving…" : retry ? "Retry" : skipped ? "Undo skip" : "Skip next";
      const targetAtMs = skipped ? occurrence.skippedAtMs : occurrence?.nextAtMs;
      action.disabled = !!alarmSkipPending || !!alarmSavePending || !!alarmDeletePending || setupRestorePending ||
        (!retry && targetAtMs == null);
      action.setAttribute("aria-label", `${action.textContent} for ${alarm.label || "alarm"} at ${fmtAlarmTime(alarm.hour, alarm.minute)}`);
      action.title = skipped ? "Restore this scheduled ring" : "Skip one scheduled ring; snoozes keep their own timer";
      action.addEventListener("click", () => retry ? refreshAlarmOccurrences()
        : changeAlarmSkip(alarm.id, !skipped, skipped ? occurrence.skippedAtMs : occurrence.nextAtMs));
      footer.append(detail);
      tools.append(action);
    }
    footer.append(tools);
    li.append(footer);
    list.append(li);
  });
  list.scrollTop = scrollTop;
  const settled = !alarmSavePending && !alarmSkipPending && !alarmDeletePending && !setupRestorePending;
  const canRestore = !ringing && $("#pane-alarms").classList.contains("on") && !$("#pane-alarms").classList.contains("editing");
  if (focusedId) {
    const row = Array.from(list.children).find(row => row.dataset.id === focusedId);
    const target = row?.querySelector(focusedAction);
    if (target && !target.disabled) {
      target.focus({ preventScroll: true });
      if (settled) pendingAlarmFocus = null;
    }
  } else if (settled && pendingAlarmFocus) {
    if (canRestore && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
      const row = Array.from(list.children).find(entry => entry.dataset.id === pendingAlarmFocus.id);
      const target = row?.querySelector(pendingAlarmFocus.action);
      if (target && !target.disabled) target.focus({ preventScroll: true });
    }
    pendingAlarmFocus = null;
  }
}

/** Show a chosen folder and how much it has in it. */
function showFolderCounts(info, selector) {
  $(selector).textContent = info.count
    ? `${info.name || info.path}  —  ${info.count} playable file${info.count === 1 ? "" : "s"}`
    : `${info.name || info.path}  —  nothing playable in here`;
  $(selector).title = info.path;
  $(selector).classList.toggle("warn", selector === "#backup-path" && !info.count);
  say(
    info.count ? info.count + " tracks found" : "no playable audio in that folder",
    info.count ? "good" : "bad"
  );
}

const folderLabelRequests = new Map();
const folderPickerRequests = new Map();

/** Fill in the folder rows from what is stored, with a fresh file count. */
async function refreshFolderLabels() {
  // An unset backup folder skips the music fallback. Desktop alarms still
  // have their native emergency tone, but ordinary listening does not.
  const rows = [
    { key: "shuffleFolder", selector: "#folder-path", critical: false },
    { key: "backupFolder", selector: "#backup-path", critical: true },
  ];
  const settings = state.settings;
  const request = Symbol();
  for (const row of rows) folderLabelRequests.set(row.key, request);
  for (const row of rows) {
    if (folderLabelRequests.get(row.key) !== request || state.settings !== settings) continue;
    const path = settings[row.key];
    const current = () => folderLabelRequests.get(row.key) === request &&
      state.settings === settings && settings[row.key] === path;
    const el = $(row.selector);
    if (!path) {
      el.textContent = row.critical
        ? "No backup folder chosen"
        : "No folder chosen";
      el.classList.toggle("warn", row.critical);
      el.title = "";
      continue;
    }
    try {
      const info = await folderCommand("folder_info", { path });
      if (!current()) continue;
      el.textContent = info.count
        ? `${info.name || path}  —  ${info.count} playable file${info.count === 1 ? "" : "s"}`
        : `${info.name || path}  —  nothing playable in here`;
      el.classList.toggle("warn", row.critical && !info.count);
      el.title = path;
    } catch (error) {
      if (!current()) continue;
      el.textContent = IS_ANDROID ? "Choose this folder again: " + String(error) : path + "  —  unreadable";
      el.classList.toggle("warn", row.critical);
      el.title = path;
    }
  }
}

async function pickSettingsFolder(key, selector) {
  const request = Symbol();
  const epoch = setupRestoreEpoch;
  folderPickerRequests.set(key, request);
  const current = () => folderPickerRequests.get(key) === request &&
    epoch === setupRestoreEpoch && !setupRestorePending;
  try {
    const info = await folderCommand("pick_folder");
    if (!info || !current()) return;
    folderLabelRequests.delete(key);
    state.settings[key] = info.path;
    saveSettings(null, key);
    showFolderCounts(info, selector);
  } catch (error) {
    if (current()) say(String(error), "bad");
  }
}

function renderSettings() {
  alarmReadiness.invalidate();
  $$(".settings .row").forEach((row) => {
    const key = row.dataset.setting;
    const sw = row.querySelector(".sw");
    sw.checked = !!state.settings[key];
    const label = row.querySelector("span");
    if (label && !sw.getAttribute("aria-labelledby")) sw.setAttribute("aria-label", label.textContent.trim());
  });
  const vol = Math.round((state.settings.volume ?? 0.8) * 100);
  $("#volume").value = vol;
  syncSlider($("#volume"), $("#volval"));
  if (IS_ANDROID) return;
  const closeLabel = state.settings.minimizeToTray === false ? "Close Aerowave" : "Close to tray";
  $("#btn-close").title = closeLabel;
  $("#btn-close").setAttribute("aria-label", closeLabel);
  $("#sleep-action").value = state.settings.sleepTimerAction || "stop";
  renderSleepTimer();
  renderPowerStatus();
}

// ------------------------------------------------------------ persisting ---

let stationSaveTail = Promise.resolve();
let stationSaveFailures = 0;
let stationStateRevision = 0;

/**
 * Station writes run in order and take their snapshot only at the head of the
 * queue. A failed Browse addition therefore cannot leak into a later edit,
 * while a successful one is committed to live state before that edit runs.
 */
function saveStations({
  extraStation = null, extraStationMatch = extraStation, artworkUrlForAdd = null, move = null, patch = null, position = null,
  removeId = null, directoryEvidence = null, onSuccess = null, onFailure = null,
} = {}) {
  if (setupRestorePending) return Promise.resolve(false);
  ++stationStateRevision;
  const run = async () => {
    const stations = state.stations.map((station) => ({ ...station }));
    const directoryUpdates = new Map();
    if (directoryEvidence) {
      for (const station of stations) {
        const uuids = directoryEvidence(station);
        if (uuids) {
          station.directoryUuids = uuids;
          directoryUpdates.set(station.id, uuids);
        }
      }
      if (!directoryUpdates.size) return false;
    }
    const changes = { ...patch?.changes };
    if (patch) {
      const station = stations.find(item => item.id === patch.id);
      if (patch.when && !patch.when(station)) return false;
      if (station) {
        // Older promotions matched Recent only by URL. Preserve that link
        // before an edit replaces the address, without changing the station ID.
        if (!station.recentId && changes.url && station.url !== changes.url) {
          const recent = recentStations().find(item => item.id !== station.id &&
            sameSavedStream(item, station) && resolveRecentStation(item).id === station.id);
          if (recent) changes.recentId = recent.id;
        }
        Object.assign(station, changes);
        if (Number.isInteger(position) && position >= 0) {
          const from = stations.indexOf(station);
          const to = Math.min(position, stations.length - 1);
          if (from >= 0 && to !== from) {
            stations.splice(from, 1);
            stations.splice(to, 0, station);
          }
        }
      } else if (patch.create) stations.push({ id: patch.id, ...changes });
      else { say("This station was removed. Cancel this edit and add it again.", "bad"); return false; }
    }
    if (removeId !== null) {
      const index = stations.findIndex(station => station.id === removeId);
      if (index >= 0) stations.splice(index, 1);
    }
    if (move) {
      const index = stations.findIndex(station => station.id === move.id);
      const anchor = stations.findIndex(station => station.id === move.targetId);
      if (index < 0 || anchor < 0 || index === anchor) return false;
      const target = anchor - (index < anchor ? 1 : 0) + (move.after ? 1 : 0);
      if (index === target) return false;
      const [station] = stations.splice(index, 1);
      stations.splice(target, 0, station);
    }
    let addedStation = null;
    let linkedStationId = null;
    if (extraStation) {
      const existing = matchRecentStation(stations, extraStation.recentId, extraStationMatch);
      if (!existing) {
        addedStation = { ...extraStation };
        const logo = artworkUrlForAdd?.();
        if (logo) addedStation.logo = logo;
        stations.push(addedStation);
      } else if (extraStation.recentId && !existing.recentId) {
        existing.recentId = extraStation.recentId;
        linkedStationId = existing.id;
      }
    }
    try {
      await invoke("save_stations", { stations });
    } catch (error) {
      stationSaveFailures++;
      try {
        if (onFailure) onFailure(error);
      } catch (callbackError) {
        say(String(callbackError), "bad");
      }
      say(String(error), "bad");
      return false;
    }

    try {
      // Commit just the accepted operation. Artwork may have changed while
      // this write was pending and has its own queued save.
      if (patch) {
        const station = state.stations.find(item => item.id === patch.id);
        if (station) {
          Object.assign(station, changes);
          if (Number.isInteger(position) && position >= 0) {
            const from = state.stations.indexOf(station);
            const to = Math.min(position, state.stations.length - 1);
            if (from >= 0 && to !== from) {
              state.stations.splice(from, 1);
              state.stations.splice(to, 0, station);
            }
          }
        }
        else if (patch.create) state.stations.push({ id: patch.id, ...changes });
      }
      if (removeId !== null) state.stations = state.stations.filter(station => station.id !== removeId);
      if (move) {
        const order = new Map(stations.map((station, index) => [station.id, index]));
        state.stations.sort((a, b) => (order.get(a.id) ?? stations.length) - (order.get(b.id) ?? stations.length));
      }
      if (addedStation) state.stations.push(addedStation);
      if (directoryUpdates.size) {
        for (const station of state.stations) {
          if (directoryUpdates.has(station.id)) station.directoryUuids = directoryUpdates.get(station.id);
        }
      }
      if (linkedStationId !== null) {
        const linked = state.stations.find(station => station.id === linkedStationId);
        if (linked) linked.recentId = extraStation.recentId;
      }
      if (onSuccess) onSuccess(addedStation);
      // A picture decoded during an accepted add owns a later guarded write.
      const logo = addedStation && artworkUrlForAdd?.();
      if (logo && logo !== addedStation.logo) saveStationArtwork(addedStation, logo);
    } catch (error) {
      // Persistence already succeeded. Keep the queue moving even if a view
      // refresh fails rather than replaying a durable write as though it did not.
      say(String(error), "bad");
    }
    ++stationStateRevision;
    if (IS_ANDROID) {
      try {
        await syncAndroidAlarms();
      } catch (error) {
        // The stations are already durable; an alarm-sync problem must not
        // roll back the saved row or make Add claim persistence failed.
        say(String(error), "bad");
      }
    }
    return true;
  };

  const result = stationSaveTail.then(run, run);
  stationSaveTail = result.then(() => undefined, () => undefined);
  return result;
}
async function saveAlarms(alarms = state.alarms) {
  if (IS_ANDROID && androidAlarmWriteError()) {
    say(androidAlarmWriteError(), "bad", true);
    return false;
  }
  if (setupRestorePending) {
    say("Wait for the setup restore to finish.", "bad");
    return false;
  }
  if (alarmSavePending || alarmSkipPending) {
    say("Wait for the current alarm change to finish.", "bad");
    return false;
  }
  if (!IS_ANDROID && alarmReadbackPending) {
    try { await refreshDesktopAlarms(); }
    catch (error) {
      say("Could not confirm the saved alarms: " + String(error) + ". Try again to refresh before changing another alarm.", "bad", true);
      return false;
    }
    say("Alarm list refreshed. Review it, then try your change again.", "bad", true);
    return false;
  }
  alarmSavePending++;
  try {
    if (IS_ANDROID) await syncAndroidAlarms(true, alarms);
    else {
      await invoke("save_alarms", { alarms });
      // A one-shot can fire while the save reply travels back. Read the
      // scheduler's current state instead of restoring the submitted list.
      alarmReadbackPending = true;
      try { await refreshDesktopAlarms(); }
      catch (error) {
        say("Alarm change saved, but its current state could not be confirmed: " + String(error) + ". Refresh the alarm list before changing another alarm.", "bad", true);
        return false;
      }
      if (alarmReadbackPending) {
        say("Alarm change saved, but its current state could not be confirmed. Refresh the alarm list before changing another alarm.", "bad", true);
        return false;
      }
    }
    refreshNextAlarm();
    if (!IS_ANDROID) refreshPowerStatus();
    return true;
  } catch (error) {
    say(String(error), "bad", true);
    return false;
  } finally {
    alarmSavePending--;
    renderAlarms();
  }
}

let settingsSaveTimer = null;
let settingsAutostartIntent = null;
let settingsDirty = false;
let settingsRevision = 0;
const settingEditRevisions = new Map();
let settingsAutostartRevision = 0;
let settingsReadRequest = 0;
let settingsReadback = null;
let settingsSaveTail = Promise.resolve();
let pendingSettingsSave = null;
let settingsSaveFailures = 0;
function saveSettings(explicitAutostart = null, key = null) {
  if (setupRestorePending) return;
  if (configLoadError) {
    say("Settings are protected while recovery is needed. See Settings storage.", "bad", true);
    return;
  }
  if (explicitAutostart !== null) {
    settingsAutostartIntent = explicitAutostart;
    state.settings.startWithWindows = explicitAutostart;
    settingsAutostartRevision = settingsRevision + 1;
    key = "startWithWindows";
  }
  settingsDirty = true;
  alarmReadiness.invalidate();
  settingsRevision++;
  settingEditRevisions.set(key, settingsRevision);
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    settingsSaveTimer = null;
    flushSettings();
  }, 250);
}

function queueSettingsSave() {
  settingsDirty = false;
  const revision = settingsRevision;
  const explicitAutostart = settingsAutostartIntent;
  settingsAutostartIntent = null;
  const snapshot = { ...state.settings };
  const localFields = new Set(settingEditRevisions.keys());
  const historySource = localFields.has("recentStations") ? historyRecordedSource : null;
  const queuedReadback = settingsReadback;
  const autostartRevision = settingsAutostartRevision;
  const save = async () => {
    const settings = { ...snapshot };
    if (settingsReadback && settingsReadback !== queuedReadback && !localFields.has(null)) {
      for (const [key, value] of Object.entries(settingsReadback)) {
        if (!localFields.has(key)) settings[key] = value;
      }
    }
    if (explicitAutostart === null && settingsAutostartRevision === autostartRevision) {
      settings.startWithWindows = state.settings.startWithWindows;
    }
    try {
      const reflectedAutostart = await invoke("save_settings", { settings, explicitAutostart });
      ++settingsReadRequest;
      if (reflectedAutostart === false && settingsAutostartRevision === autostartRevision) {
        state.settings.startWithWindows = false;
        $("#setting-startup").checked = false;
      }
    } catch (error) {
      settingsSaveFailures++;
      say(String(error), "bad");
      // A later local edit must not be overwritten by this failed snapshot's
      // readback. The last failed save still reflects what reached the store.
      if (settingsRevision === revision) {
        try {
          await loadState(revision);
        } catch (readError) {
          say(String(readError), "bad");
        }
        // A repaired disk can record this listen on a later progress event.
        // A persistently failing disk must not be retried on every timeupdate.
        if (historySource && historySource === historyRecordedSource && settingsRevision === revision) {
          historyRetryAt = performance.now() + 15000;
        }
      }
      return false;
    } finally {
      // Keep older failed edits in the live draft if a newer save can still
      // carry them. A confirmed write retires only the fields it captured.
      if (settingsRevision === revision) settingEditRevisions.clear();
    }
    for (const [key, editedAt] of settingEditRevisions) {
      if (editedAt <= revision) settingEditRevisions.delete(key);
    }
    if (IS_ANDROID) syncAndroidAlarms().catch((error) => say(String(error), "bad"));
    else refreshPowerStatus();
    return true;
  };
  const result = settingsSaveTail.then(save, save);
  settingsSaveTail = result.then(() => undefined, () => undefined);
  pendingSettingsSave = result;
  result.then(() => { if (pendingSettingsSave === result) pendingSettingsSave = null; });
  return result;
}

async function flushSettings() {
  let saved = true;
  const failuresAtStart = settingsSaveFailures;
  while (true) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    const current = settingsDirty ? queueSettingsSave() : pendingSettingsSave;
    if (!current) return saved && settingsSaveFailures === failuresAtStart;
    saved = (await current) && saved;
    // A setting can change while an earlier save is in flight. Keep draining
    // until closing cannot discard a newer edit still in its debounce window.
    if (!settingsDirty && !pendingSettingsSave) {
      return saved && settingsSaveFailures === failuresAtStart;
    }
  }
}

async function loadState(expectedSettingsRevision = null) {
  const setupRequest = setupRestoreEpoch;
  const alarmRequest = ++alarmStateRequest;
  const stationRevision = stationStateRevision;
  const settingsRequest = ++settingsReadRequest;
  const loaded = await invoke("get_state");
  if (!loaded || !Array.isArray(loaded.stations) || !Array.isArray(loaded.alarms) || !loaded.settings) {
    throw new Error("The saved settings response was incomplete");
  }
  if (setupRestorePending || setupRequest !== setupRestoreEpoch) return;
  if (expectedSettingsRevision !== null && expectedSettingsRevision !== settingsRevision) return;
  if (alarmRequest !== alarmStateRequest || (IS_ANDROID && androidAlarmSnapshot?.initialized))
    loaded.alarms = state.alarms;
  if (stationRevision !== stationStateRevision) loaded.stations = state.stations;
  if (settingsRequest !== settingsReadRequest) {
    loaded.settings = state.settings;
  } else {
    settingsReadback = { ...loaded.settings };
    if (expectedSettingsRevision === null && settingEditRevisions.size) {
      loaded.settings = { ...settingsReadback };
      for (const key of settingEditRevisions.keys()) {
        if (key === null) Object.assign(loaded.settings, state.settings);
        else loaded.settings[key] = state.settings[key];
      }
    }
  }
  const clockChanged = (state.settings.clock24h !== false) !== (loaded.settings.clock24h !== false);
  const wasClock = clockChanged && alarmEditorOpen() ? validateEditorTime() : null;
  state = loaded;
  if (clockChanged) {
    updateEditorClockMode(wasClock);
    tickClock();
  }
  renderStations();
  refreshBrowseIndicators();
  renderSettings();
  if (IS_ANDROID) await refreshAndroidAlarms({ initialize: true });
  renderAlarms();
  refreshNextAlarm();
  refreshFolderLabels();
  if (!IS_ANDROID) refreshPowerStatus();
}

let alarmLogExportBusy = false;

async function exportAndroidAlarmLogs() {
  if (!IS_ANDROID || alarmLogExportBusy) return;
  alarmLogExportBusy = true;
  const button = $("#android-alarm-log-export");
  const message = $("#android-alarm-log-status");
  button.disabled = true;
  button.textContent = "Exporting…";
  message.textContent = "Choose where to save recent alarm logs…";
  message.classList.remove("bad", "warn");
  try {
    const saved = await androidCommand("export_alarm_logs");
    if (saved == null) {
      message.textContent = "Export cancelled.";
    } else {
      const missing = [];
      if (saved.droppedRecords > 0) missing.push(`${saved.droppedRecords} dropped`);
      if (saved.writeFailures > 0) missing.push(`${saved.writeFailures} write failures`);
      if (saved.recoveredIncompleteData) missing.push("incomplete entries recovered");
      const partial = saved.partial || missing.length > 0;
      message.textContent = "Saved alarm logs." + (partial
        ? " Some log entries were unavailable" + (missing.length ? ` (${missing.join("; ")})` : "") + "."
        : "") + (saved.historyTruncated ? " Older entries were rotated out." : "");
      message.classList.toggle("warn", partial);
    }
  } catch (error) {
    message.textContent = "Could not export alarm logs: " + String(error) + ". Try again.";
    message.classList.add("bad");
  } finally {
    alarmLogExportBusy = false;
    button.disabled = false;
    button.textContent = "Export alarm logs";
  }
}

let backupBusy = false;
let setupRestorePending = false;
let setupRestoreEpoch = 0;
let backupRestoreContent = null;
let backupReturnFocus = null;

function backupMessage(message, bad = false) {
  $("#backup-status").textContent = message;
  $("#backup-status").classList.toggle("bad", bad);
}

function setBackupBusy(busy) {
  backupBusy = busy;
  for (const id of ["#backup-export", "#backup-import", "#backup-previous", "#backup-restore", "#backup-cancel"]) $(id).disabled = busy;
  $("#backup-preview").setAttribute("aria-busy", String(busy));
}

async function settleSetupWrites({ recovery = false } = {}) {
  const stationFailures = stationSaveFailures;
  if (recovery) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    settingsDirty = false;
    settingsAutostartIntent = null;
    settingEditRevisions.clear();
    await settingsSaveTail;
  } else if (!(await flushSettings())) throw new Error("Save your current settings successfully before continuing.");
  await stationSaveTail;
  if (!recovery && (stationEditorSaveFailed || stationFailures !== stationSaveFailures))
    throw new Error("Your station change could not be saved. Retry it or cancel the draft before continuing.");
  if (IS_ANDROID) await androidAlarmQueue;
  if (alarmSavePending || alarmEditorSaving || alarmSkipPending || alarmDeletePending)
    throw new Error("Wait for your alarm change to finish, then try again.");
}

async function exportSetup() {
  if (backupBusy) return;
  setBackupBusy(true);
  backupMessage("Preparing your backup…");
  try {
    await settleSetupWrites();
    const content = await invoke("create_backup");
    const saved = await invoke("save_backup_file", { content });
    backupMessage(saved ? "Backup exported. Keep the file somewhere safe." : "Export cancelled.");
  } catch (error) { backupMessage(String(error), true); }
  finally { setBackupBusy(false); }
}

async function previewSetupRestore(previous = false) {
  if (backupBusy) return;
  const fallbackTrigger = $(previous ? "#backup-previous" : "#backup-import");
  backupReturnFocus = (document.activeElement === $("#backup-import") || document.activeElement === $("#backup-previous"))
    ? document.activeElement : fallbackTrigger;
  setBackupBusy(true);
  backupRestoreContent = null;
  backupMessage(previous ? "Reading the recovery copy…" : "Choose a backup file…");
  try {
    const content = await invoke(previous ? "read_recovery_backup" : "read_backup_file");
    if (content == null) { backupMessage(previous ? "No previous setup yet. A recovery copy is kept when you restore a backup." : "Restore cancelled."); return; }
    if (previous && IS_ANDROID && typeof content === "object" && "rawRecoverySaved" in content) {
      backupMessage(content.rawRecoverySaved
        ? (content.includesUnreadableAlarms
          ? "Recovery archive saved. Extract it to access the original unreadable alarm data and settings. Repair the JSON before importing."
          : "Recovery copy saved. Edit a separate copy before importing. Aerowave checks the 2 MiB limit after formatting.")
        : "Save cancelled. The recovery copy is still available under Previous setup.");
      return;
    }
    const preview = await invoke("inspect_backup", { content });
    if (ringing || $("#power-countdown").open) throw new Error("Finish the active alarm or power countdown before restoring.");
    backupRestoreContent = content;
    const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;
    $("#backup-summary").textContent = `${count(preview.stationCount, "station")} · ${count(preview.alarmCount, "alarm")}. Your current setup has ${count(state.stations.length, "station")} and ${count(state.alarms.length, "alarm")}.`;
    $("#backup-error").textContent = (preview.warnings || []).join(" ");
    $("#backup-preview").showModal();
    backupMessage("Backup checked. Review it before restoring.");
  } catch (error) { backupMessage(String(error), true); }
  finally {
    setBackupBusy(false);
    if ($("#backup-preview").open) $("#backup-cancel").focus();
    else if (backupReturnFocus?.isConnected && (document.activeElement === document.body || !document.activeElement?.isConnected)) {
      backupReturnFocus.focus();
      backupReturnFocus = null;
    }
  }
}

function cancelSetupRestore() {
  if (backupBusy) return;
  backupRestoreContent = null;
  $("#backup-preview").close();
  const target = backupReturnFocus?.isConnected ? backupReturnFocus : $("#backup-import");
  backupReturnFocus = null;
  target.focus();
}

function interruptBackupPreview() {
  if (!$("#backup-preview").open) return;
  $("#backup-preview").close();
  if (!backupBusy) backupRestoreContent = null;
  backupMessage("An alarm interrupted the restore preview. Choose your backup again after dismissing it.", true);
}

async function restoreSetup() {
  if (backupBusy || backupRestoreContent == null) return;
  setupRestorePending = true;
  ++setupRestoreEpoch;
  setBackupBusy(true);
  $("#backup-restore").textContent = "Restoring…";
  $("#backup-error").textContent = "";
  let restoreFailed = false;
  let restoredFocusTarget = null;
  try {
    await settleSetupWrites({ recovery: !!configLoadError });
    if (ringing || $("#power-countdown").open) throw new Error("Finish the active alarm or power countdown before restoring.");
    const { rawRecoveryPath, unreadableNativeRecovery, ...restored } = await invoke("restore_backup", { content: backupRestoreContent });
    if (IS_ANDROID) {
      // Replies captured before restore must not replace the restored alarms.
      ++androidAlarmRequest;
      androidAlarmSnapshot = null;
      ++androidAlarmSourceRequest;
      setAndroidAlarmError("source", null);
    }
    closeStationEditor();
    stopPlayback(false);
    ++settingsRevision;
    ++alarmStateRequest;
    state = restored;
    await showConfigLocation();
    await refreshStorageStatus();
    if (IS_ANDROID) await refreshAndroidAlarms();
    renderStations();
    refreshBrowseIndicators();
    renderAlarms();
    renderSettings();
    refreshNextAlarm();
    refreshFolderLabels();
    backupRestoreContent = null;
    $("#backup-preview").close();
    let message = "Backup restored. Review your alarms and folders before switching alarms on.";
    if (unreadableNativeRecovery) {
      message += " The previous Android alarms were unreadable. Use Previous setup to save an archive of the original alarm data and settings before restoring another backup.";
    } else if (rawRecoveryPath) {
      message += IS_ANDROID
        ? " Use Previous setup to save the recovery copy of your old settings and alarms before restoring another backup."
        : " Original settings were kept at " + rawRecoveryPath + ".";
    }
    backupMessage(message);
    say("Backup restored; imported alarms are off.", "good");
    restoredFocusTarget = backupReturnFocus?.isConnected ? backupReturnFocus : $("#backup-import");
    backupReturnFocus = null;
  } catch (error) {
    restoreFailed = true;
    $("#backup-error").textContent = String(error);
    backupMessage("Restore needs attention: " + String(error), true);
  } finally {
    ++setupRestoreEpoch;
    setupRestorePending = false;
    setBackupBusy(false);
    $("#backup-restore").textContent = "Restore backup";
    if (!restoreFailed && restoredFocusTarget?.isConnected && !ringing && !$("#backup-preview").open &&
        (document.activeElement === document.body || !document.activeElement?.isConnected ||
         document.activeElement === $("#backup-restore") || document.activeElement === $("#backup-cancel"))) {
      restoredFocusTarget.focus();
    }
    await showConfigLocation();
    await refreshStorageStatus();
    if (restoreFailed) {
      // A cross-store restore may have committed imported, disabled alarms
      // before a later receipt repair failed. Display the actual live state.
      if (IS_ANDROID) {
        ++androidAlarmRequest;
        androidAlarmSnapshot = null;
      }
      try { await loadState(); }
      catch (error) { say("Could not refresh settings after restore: " + error, "bad", true); }
    }
  }
}

const activeWindowActions = new Set();
let windowActionPreviousInert = false;

function requestWindowAction(action) {
  invoke("request_window_action", { action }).catch((error) => say(String(error), "bad"));
}

async function handleWindowAction({ requestId }) {
  if (requestId == null || activeWindowActions.has(requestId)) return;
  const stationFailures = stationSaveFailures;
  if (!activeWindowActions.size) {
    windowActionPreviousInert = !!document.body.inert;
    document.body.inert = true;
  }
  activeWindowActions.add(requestId);
  let acknowledged = false;
  let saved = false;
  try {
    // Acknowledge before waiting for disk or Windows startup integration.
    // Rust only uses its fallback when the webview never answers at all.
    acknowledged = await invoke("acknowledge_window_action", { requestId });
    if (!acknowledged) return;
    if (backupBusy) {
      say("Finish the backup or restore before closing Aerowave.", "bad");
      return;
    }
    if (alarmSavePending || alarmEditorSaving || alarmSkipPending) {
      say("Wait for your alarm change to finish before closing Aerowave.", "bad");
      return;
    }
    let stationTail;
    do {
      stationTail = stationSaveTail;
      await stationTail;
    } while (stationTail !== stationSaveTail);
    if (stationEditorSaveFailed || stationFailures !== stationSaveFailures) {
      say("Your station change could not be saved. Retry it or cancel the draft before closing Aerowave.", "bad");
      return;
    }
    saved = await flushSettings();
  } catch (error) {
    say(String(error), "bad");
  } finally {
    if (acknowledged) {
      try {
        await invoke("complete_window_action", { requestId, saved });
      } catch (error) {
        say(String(error), "bad");
      }
    }
    activeWindowActions.delete(requestId);
    if (!activeWindowActions.size) document.body.inert = windowActionPreviousInert;
  }
}

// -------------------------------------------------------- station editor ---

let editingStation = null;
let stationEditorReturnFocus = null;
let stationEditorInitialPosition = null;

function setStationFieldValidity(id, invalid, baseDescribedBy = "") {
  const field = $(id);
  field.setAttribute("aria-invalid", invalid ? "true" : "false");
  const describedBy = [baseDescribedBy, invalid ? "st-note" : ""].filter(Boolean).join(" ");
  if (describedBy) field.setAttribute("aria-describedby", describedBy);
  else field.removeAttribute("aria-describedby");
}

function validateStationUrl(url) {
  if (!url) return "Enter a stream URL.";
  if (!/^https?:\/\//i.test(url)) return "The URL must start with http:// or https://";
  try { new URL(url); }
  catch { return "Enter a valid stream URL."; }
  return null;
}

function openStationEditor(station) {
  if (stationEditorSaving || setupRestorePending) return;
  cancelStationTest();
  stationEditorSaveFailed = false;
  stationEditorReturnFocus = { element: document.activeElement, stationId: station?.id };
  editingStation = station || null;
  stationDraftId = station?.id || newId();
  $("#station-editor-title").textContent = station ? "Edit station" : "Add station";
  $("#st-name").value = station ? station.name : "";
  $("#st-url").value = station ? station.url : "";
  $("#st-tag").value = station ? station.tag || "" : "";
  const positionRow = $("#st-position-row");
  const positionSelect = $("#st-position");
  positionSelect.replaceChildren();
  const canSetPosition = !IS_ANDROID && !!station && state.stations.length > 1;
  positionRow.hidden = !canSetPosition;
  stationEditorInitialPosition = null;
  if (canSetPosition) {
    const currentIndex = Math.max(0, state.stations.findIndex(item => item.id === station.id));
    state.stations.forEach((_, index) => {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = index === 0 ? "1 (first)"
        : index === state.stations.length - 1 ? `${state.stations.length} (last)` : String(index + 1);
      if (index === currentIndex) option.selected = true;
      positionSelect.append(option);
    });
    stationEditorInitialPosition = String(currentIndex);
    positionSelect.value = stationEditorInitialPosition;
  }
  setStationFieldValidity("#st-name", false);
  setStationFieldValidity("#st-url", false, "st-url-hint");
  $("#st-note").textContent = "";
  $("#st-note").className = "editor-note";
  $("#st-delete").hidden = !station;
  $("#st-delete").classList.toggle("hidden", !station);
  $("#station-editor").hidden = false;
  $("#station-editor").classList.remove("hidden");
  $("#pane-radio").classList.add("editing");
  if (IS_ANDROID) renderAndroidMiniPlayer();
  if (IS_ANDROID) {
    dismissAndroidKeyboard();
    $("#station-editor-title").focus({ preventScroll: true });
  } else $("#st-name").focus();
}

function closeStationEditor() {
  if (stationEditorSaving) return;
  const wasOpen = !$("#station-editor").classList.contains("hidden");
  if (wasOpen) dismissAndroidKeyboard();
  cancelStationTest();
  stationEditorSaveFailed = false;
  editingStation = null;
  stationDraftId = null;
  stationEditorInitialPosition = null;
  $("#station-editor").hidden = true;
  $("#station-editor").classList.add("hidden");
  $("#pane-radio").classList.remove("editing");
  if (IS_ANDROID) renderAndroidMiniPlayer();
  if (wasOpen && $("#pane-radio").classList.contains("on")) {
    const row = Array.from($("#station-list").children).find((entry) => entry.dataset.id === stationEditorReturnFocus?.stationId);
    const target = row?.querySelector(".station-edit") ||
      (stationEditorReturnFocus?.element?.isConnected ? stationEditorReturnFocus.element : $("#btn-add-station"));
    target.focus();
  }
  stationEditorReturnFocus = null;
}

let stationEditorSaving = false;
let stationEditorSaveFailed = false;
let stationDraftId = null;

async function saveStationEditorChange(change, message) {
  if (stationEditorSaving || setupRestorePending) return;
  cancelStationTest();
  stationEditorSaving = true;
  const editor = $("#station-editor");
  editor.inert = true;
  editor.setAttribute("aria-busy", "true");
  let saved;
  let saveError = null;
  try {
    saved = await saveStations({ ...change, onFailure: error => { saveError = error; } });
  }
  finally {
    stationEditorSaving = false;
    editor.inert = false;
    editor.removeAttribute("aria-busy");
  }
  if (!saved) {
    stationEditorSaveFailed = true;
    $("#st-note").textContent = saveError
      ? "Could not save. " + String(saveError)
      : "Could not save. Your draft is still here; try again.";
    $("#st-note").className = "editor-note bad";
    return;
  }
  renderStations();
  renderAlarms();
  refreshBrowseIndicators();
  closeStationEditor();
  say(message, "good");
}

// ---------------------------------------------------------- alarm editor ---

let editingAlarm = null;
let alarmDraftRevision = null;
let androidAlarmDraftState = null;
let androidAlarmDraftStale = false;
let alarmDraftId = null;
let alarmDraftEnabled = true;
let alarmCopySourceId = null;
let alarmEditorSaving = false;
let editorDays = [];
let editorKind = "station";
let editorFolderRequest = 0;
let editorFolder = null;
let editorReturnFocus = null;
const ALARM_REPEATS = { once: [], weekdays: [0, 1, 2, 3, 4], weekends: [5, 6], daily: [0, 1, 2, 3, 4, 5, 6] };

function newId() {
  return "a" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/**
 * An alarm keeps a 24-hour time whatever the clock setting says. On a
 * 12-hour clock the hour field holds 1-12 and the AM/PM pair carries the
 * rest of it, so these two functions are the only places that cross that
 * boundary - everything else works in the hour the alarm is stored with.
 */
const editorUses12h = () => state.settings.clock24h === false;
let editorPm = false;
let editorQuickMins = 0;
let editorTimeRequest = 0;
let editorPendingTime = 0;

function setAlarmFieldValidity(id, invalid) {
  const field = $(id);
  field.setAttribute("aria-invalid", invalid ? "true" : "false");
  const errorId = id === "#al-station" ? "al-sourcenote" : "al-time-note";
  if (invalid) field.setAttribute("aria-describedby", errorId);
  else field.removeAttribute("aria-describedby");
}

function setAlarmTimeError(message = "") {
  const note = $("#al-time-note");
  note.textContent = message;
  note.hidden = !message;
}

function showAlarmTimeError(check) {
  setAlarmFieldValidity("#al-hour", check.field === "#al-hour");
  setAlarmFieldValidity("#al-minute", check.field === "#al-minute");
  setAlarmTimeError(check.error);
}

function clearAlarmFieldValidity() {
  for (const id of ["#al-hour", "#al-minute", "#al-station"]) setAlarmFieldValidity(id, false);
  setAlarmTimeError("");
}

function showAlarmSourceHint() {
  const note = $("#al-sourcenote");
  note.className = "editor-note";
  note.textContent =
    editorKind === "folder"
      ? "A random track repeats until you answer the alarm. Snoozing keeps the same track."
      : IS_ANDROID
        ? "If the stream cannot play, backup music takes over, followed by the phone’s alarm sound."
        : "If the stream will not start within twelve seconds, the backup folder plays instead.";
  // Both sources try backup music before the platform emergency sound.
  if (!state.settings.backupFolder) {
    note.className = "editor-note" + (IS_ANDROID ? "" : " bad");
    note.textContent += IS_ANDROID
      ? " Without backup music, the phone’s alarm sound is the fallback."
      : " Choose backup music in Settings; the built-in offline tone is the final fallback.";
  }
}

function setEditorHour(hour) {
  editorPm = hour >= 12;
  $("#al-hour").value = editorUses12h() ? String(hour % 12 || 12) : pad2(hour);
}

function setEditorTime(hour, minute, quickMins = 0) {
  ++editorTimeRequest;
  // Only the RING IN chips pass a span, so every other way of moving the
  // time - typing, the steppers, AM/PM - puts the row back to nothing lit.
  editorQuickMins = quickMins;
  setEditorHour(hour);
  $("#al-minute").value = pad2(minute);
  setAlarmFieldValidity("#al-hour", false);
  setAlarmFieldValidity("#al-minute", false);
  setAlarmTimeError("");
  syncTimeUi();
}

function validateEditorTime() {
  const rawHour = $("#al-hour").value.trim();
  const rawMinute = $("#al-minute").value.trim();
  if (!/^\d{1,2}$/.test(rawHour)) {
    return {
      ok: false,
      field: "#al-hour",
      error: editorUses12h() ? "Enter an hour from 1 to 12." : "Enter an hour from 0 to 23.",
    };
  }
  const typed = Number(rawHour);
  let hour;
  if (editorUses12h()) {
    if (typed < 1 || typed > 12) return { ok: false, field: "#al-hour", error: "Enter an hour from 1 to 12." };
    hour = (typed % 12) + (editorPm ? 12 : 0);
  } else {
    if (typed < 0 || typed > 23) return { ok: false, field: "#al-hour", error: "Enter an hour from 0 to 23." };
    hour = typed;
  }
  if (!/^\d{1,2}$/.test(rawMinute)) {
    return { ok: false, field: "#al-minute", hour, error: "Enter a minute from 00 to 59." };
  }
  const minute = Number(rawMinute);
  if (minute < 0 || minute > 59) return { ok: false, field: "#al-minute", hour, error: "Enter a minute from 00 to 59." };
  return { ok: true, hour, minute };
}

function readEditorTime() {
  const typed = parseInt($("#al-hour").value, 10) || 0;
  const minute = Math.min(59, Math.max(0, parseInt($("#al-minute").value, 10) || 0));
  // A typed 0 on a 12-hour clock means midnight, which that clock calls 12.
  const hour = editorUses12h()
    ? (Math.min(12, Math.max(1, typed || 12)) % 12) + (editorPm ? 12 : 0)
    : Math.min(23, Math.max(0, typed));
  return { hour, minute };
}

/** Everything downstream of those two fields: which of AM and PM is lit,
 *  which quick-set chip matches, and the line saying when it next rings. */
function syncTimeUi() {
  const { hour } = readEditorTime();
  const isPm = editorUses12h() ? editorPm : hour >= 12;
  $$("#al-meridiem .chip").forEach((btn) => {
    const lit = (btn.dataset.ampm === "pm") === isPm;
    btn.classList.toggle("on", lit);
    btn.setAttribute("aria-pressed", String(lit));
  });
  $$("#al-quick .chip").forEach((chip) => {
    const selected = +chip.dataset.mins === editorQuickMins;
    chip.classList.toggle("on", selected);
    chip.setAttribute("aria-pressed", String(selected));
  });
  syncRepeatUi();
  updateDayHint();
}

function syncRepeatUi() {
  $$("#al-days button").forEach((button) => {
    const selected = editorDays.includes(+button.dataset.day);
    button.classList.toggle("on", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  $$("#al-repeat-presets .chip").forEach((button) => {
    const days = ALARM_REPEATS[button.dataset.repeat];
    const selected = days.length === editorDays.length && days.every((day) => editorDays.includes(day));
    button.classList.toggle("on", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
}

function setEditorRepeat(preset) {
  ++editorTimeRequest;
  editorDays = [...ALARM_REPEATS[preset]];
  editorQuickMins = 0;
  syncTimeUi();
}

/**
 * RING IN is a timer, not a clock: it moves the alarm to a span from now
 * rather than to a time of day. The span is rounded up to the next whole
 * minute because the scheduler fires on the minute, and a nap set for
 * fifteen minutes should not go off in fourteen and a bit.
 */
async function setEditorTimeIn(mins) {
  const request = ++editorTimeRequest;
  editorPendingTime = request;
  const atMs = Math.ceil((Date.now() + mins * 60000) / 60000) * 60000;
  let at;
  try {
    at = await invoke("local_time", { atMs });
  } catch (error) {
    if (editorPendingTime === request) editorPendingTime = 0;
    if (request === editorTimeRequest) say("Could not read the alarm time: " + error, "bad");
    return;
  }
  if (request !== editorTimeRequest) return;
  // A span from now can only happen once. Leaving days selected would give
  // an alarm that repeats at that time instead - not what the chip says.
  editorDays = [];
  setEditorTime(at.hour, at.minute, mins);
}

const alarmEditorOpen = () => alarmDraftId !== null && !$("#alarm-editor").hidden && !$("#alarm-editor").classList.contains("hidden");

function setClockModeUi() {
  const hidden = !editorUses12h();
  $("#al-meridiem").hidden = hidden;
  $("#al-meridiem").classList.toggle("hidden", hidden);
}

/** AM and PM mean nothing on a 24-hour clock, so the pair comes and goes
 *  with that setting, and the time is rewritten in the reading it wants. */
function applyClockMode(hour, minute) {
  setClockModeUi();
  setEditorTime(hour, minute);
}

function updateEditorClockMode(was) {
  setClockModeUi();
  if (!alarmEditorOpen()) return;
  if (typeof was?.hour === "number") setEditorHour(was.hour);
  if (was?.ok) $("#al-minute").value = pad2(was.minute);
  const recheck = validateEditorTime();
  if (recheck.ok) {
    setAlarmFieldValidity("#al-hour", false);
    setAlarmFieldValidity("#al-minute", false);
    setAlarmTimeError("");
  } else {
    showAlarmTimeError(recheck);
  }
  syncTimeUi();
}

function updateDayHint() {
  const hint = $("#al-dayhint");
  if (!IS_ANDROID && !validateEditorTime().ok) {
    hint.textContent = "Enter a valid alarm time.";
    return;
  }
  if (editorDays.length) {
    const { hour, minute } = readEditorTime();
    hint.textContent = `${daysLabel(editorDays)} at ${fmtAlarmTime(hour, minute)}`;
  } else {
    const { hour, minute } = readEditorTime();
    hint.textContent = `Once, at the next ${fmtAlarmTime(hour, minute)} · turns off after ringing`;
  }
}

function setKind(kind) {
  ++editorFolderRequest;
  editorKind = kind;
  setAlarmFieldValidity("#al-station", false);
  $$("#al-kind .chip").forEach((c) => {
    c.classList.toggle("on", c.dataset.kind === kind);
    c.setAttribute("aria-pressed", String(c.dataset.kind === kind));
  });
  $("#al-station").hidden = kind !== "station";
  $("#al-station").classList.toggle("hidden", kind !== "station");
  $("#al-folderpick").hidden = kind !== "folder";
  $("#al-folderpick").classList.toggle("hidden", kind !== "folder");
  showAlarmSourceHint();
}

function fillStationSelect(selected) {
  const sel = $("#al-station");
  sel.replaceChildren();
  if (!state.stations.length) {
    const opt = document.createElement("option");
    opt.textContent = "No stations yet";
    opt.value = "";
    sel.append(opt);
    return;
  }
  if (selected && !state.stations.some(station => station.id === selected)) {
    const missing = document.createElement("option");
    missing.value = "";
    missing.textContent = "Original station unavailable — choose a station";
    missing.selected = true;
    sel.append(missing);
  }
  state.stations.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.name;
    if (s.id === selected) opt.selected = true;
    sel.append(opt);
  });
}

/**
 * Point a select at a value, adding an option for it when the list does not
 * already offer it. A number hand-written into aerowave.json survives a trip
 * through the editor instead of being quietly reset to the nearest preset.
 */
function setSelectValue(select, value, describe) {
  const wanted = String(value);
  const known = Array.prototype.some.call(select.options, (o) => o.value === wanted);
  if (!known) {
    const option = document.createElement("option");
    option.value = wanted;
    option.textContent = describe(value);
    select.append(option);
  }
  select.value = wanted;
}

/**
 * Auto-snooze hangs off the give-up timeout: an alarm that never gives up
 * never reaches it, so say so by greying it out rather than letting the
 * setting sit there looking as though it does something.
 */
function syncAutoSnooze() {
  const select = $("#al-autosnooze");
  select.disabled = +$("#al-autostop").value === 0;
  select.title = select.disabled
    ? "Choose a ring duration to use auto-snooze"
    : "When the ring duration ends, snooze instead of stopping";
  $("#al-autosnooze-note").hidden = !select.disabled;
  if (select.disabled) select.setAttribute("aria-describedby", "al-autosnooze-note");
  else select.removeAttribute("aria-describedby");
  const snooze = +$("#al-snooze").value;
  const duration = +$("#al-autostop").value;
  const repeats = +select.value;
  $("#al-options-summary").textContent = `Snooze ${snooze} min · ${duration ? `Ring ${duration} min` : "Ring until dismissed"}` +
    (duration && repeats ? ` · Auto-snooze ${repeats}×` : "");
}

function copiedAlarmLabel(label) {
  const base = label?.trim() || "Alarm";
  const labels = new Set(state.alarms.map(alarm => alarm.label));
  let candidate = `${base} (copy)`;
  for (let n = 2; labels.has(candidate); n++) candidate = `${base} (copy ${n})`;
  return candidate;
}

function syncAlarmNameButton() {
  if (IS_ANDROID) $("#al-name-value").textContent = $("#al-label").value.trim() || "Optional name";
}

function alarmSaveCaption() {
  return IS_ANDROID && editingAlarm && !editingAlarm.enabled ? "Save & turn on" : "Save alarm";
}

function openAlarmNameDialog() {
  if (!IS_ANDROID || alarmEditorSaving || $("#alarm-editor").classList.contains("hidden")) return;
  const input = $("#al-name-input");
  input.value = $("#al-label").value;
  $("#al-name-dialog").showModal();
  input.focus();
  input.select();
}

function closeAlarmNameDialog(save = false, restoreFocus = true) {
  const dialog = $("#al-name-dialog");
  if (!dialog.open) return;
  if (save) {
    $("#al-label").value = $("#al-name-input").value.trim();
    syncAlarmNameButton();
  }
  dismissAndroidKeyboard();
  dialog.close();
  if (restoreFocus) $("#al-name-edit").focus({ preventScroll: true });
}

function openAlarmEditor(alarm, { copy = false } = {}) {
  if (alarmEditorSaving) return;
  if (!alarm && !clockNow) {
    say("Could not read the system clock. Try again.", "bad");
    tickClock();
    return;
  }
  editorReturnFocus = document.activeElement;
  editingAlarm = copy ? null : alarm || null;
  androidAlarmDraftState = IS_ANDROID && editingAlarm ? JSON.stringify(editingAlarm) : null;
  androidAlarmDraftStale = false;
  alarmDraftRevision = !copy && !IS_ANDROID ? alarm?.armingRevision ?? null : null;
  alarmDraftId = editingAlarm?.id || newId();
  alarmDraftEnabled = IS_ANDROID ? true : (alarm?.enabled ?? true);
  alarmCopySourceId = copy ? alarm?.id : null;
  // A new alarm opens on the last one that was saved. Somebody who wakes to
  // the same station, fading in over the same twenty seconds, should not have
  // to say so again - but the time and the label are theirs to fill in, so
  // those two start empty however the last one was set.
  const last = state.settings.alarmDefaults || {};
  const base = alarm || {
    hour: (clockNow.hour + 1) % 24,
    minute: 0,
    days: last.days || [],
    label: "",
    source: last.source || { kind: "station", stationId: (state.stations[0] || {}).id },
    volume: last.volume ?? 0.8,
    fadeSecs: last.fadeSecs ?? 20,
    snoozeMins: last.snoozeMins ?? 10,
    autoStopMins: last.autoStopMins ?? 30,
    autoSnoozes: last.autoSnoozes ?? 0,
  };

  $("#al-label").value = copy ? copiedAlarmLabel(base.label) : base.label || "";
  syncAlarmNameButton();
  editorDays = [...(base.days || [])];
  applyClockMode(base.hour, base.minute);

  const src = base.source || { kind: "station" };
  editorFolder = src.kind === "folder" ? src.path : null;
  showEditorFolder();
  fillStationSelect(src.kind === "station" ? src.stationId : (state.stations[0] || {}).id);
  setKind(src.kind);
  clearAlarmFieldValidity();
  const alarmVolume = Math.round((base.volume ?? 0.8) * 100);
  $("#al-volume").min = Math.min(10, alarmVolume);
  $("#al-volume").value = alarmVolume;
  syncSlider($("#al-volume"), $("#al-volval"), "%");
  setSelectValue($("#al-fade"), base.fadeSecs ?? 20, (v) => v + " s");
  setSelectValue($("#al-snooze"), base.snoozeMins ?? 10, (v) => v + " min");
  setSelectValue($("#al-autostop"), base.autoStopMins ?? 30, (v) =>
    v === 0 ? "never" : v + " min"
  );
  setSelectValue($("#al-autosnooze"), base.autoSnoozes ?? 0, (v) =>
    v === 0 ? "off" : v + " times"
  );
  syncAutoSnooze();

  $("#al-editor-title").textContent = copy ? "Duplicate alarm" : alarm ? "Edit alarm" : "New alarm";
  $("#al-copy-note").hidden = !copy;
  $("#al-copy-note").classList.toggle("hidden", !copy);
  $("#al-copy-note").textContent = "Adjust the time or repeat days, then save your copy." +
    (copy && !alarmDraftEnabled ? " This copy will be off, like the original." : "");
  $("#al-options").open = false;
  $("#al-delete").hidden = !editingAlarm;
  $("#al-delete").classList.toggle("hidden", !editingAlarm);
  $("#al-save").textContent = alarmSaveCaption();
  $("#pane-alarms").classList.add("editing");
  $("#alarm-editor").hidden = false;
  $("#alarm-editor").classList.remove("hidden");
  if (IS_ANDROID) renderAndroidMiniPlayer();
  $("#alarm-editor .alarm-editor-body").scrollTop = 0;
  if (IS_ANDROID) {
    dismissAndroidKeyboard();
    $("#al-editor-title").focus({ preventScroll: true });
  } else {
    $("#al-hour").focus({ preventScroll: true });
    $("#al-hour").select();
  }
}

function showEditorFolder(name) {
  const field = $("#al-folderpath");
  field.textContent = name || (editorFolder ? editorFolder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || editorFolder : "No folder chosen");
  field.title = editorFolder || "";
}

/**
 * Keep how this alarm was set up, for the next one to start from. Editing an
 * older alarm counts as well: the last setup touched is the one still in
 * mind, whether or not it was the newest.
 */
function rememberAlarmSetup(alarm) {
  state.settings.alarmDefaults = {
    days: [...alarm.days],
    source: alarm.source,
    volume: alarm.volume,
    fadeSecs: alarm.fadeSecs,
    snoozeMins: alarm.snoozeMins,
    autoStopMins: alarm.autoStopMins,
    autoSnoozes: alarm.autoSnoozes,
  };
  saveSettings(null, "alarmDefaults");
}

function closeAlarmEditor(savedId = null) {
  if (alarmEditorSaving) return;
  closeAlarmNameDialog(false, false);
  ++editorTimeRequest;
  ++editorFolderRequest;
  const wasOpen = !$("#alarm-editor").classList.contains("hidden");
  if (wasOpen) dismissAndroidKeyboard();
  const editedId = savedId || editingAlarm?.id || alarmCopySourceId;
  const wasCopy = !!alarmCopySourceId;
  editingAlarm = null;
  androidAlarmDraftState = null;
  androidAlarmDraftStale = false;
  alarmDraftId = null;
  alarmCopySourceId = null;
  $("#alarm-editor").hidden = true;
  $("#alarm-editor").classList.add("hidden");
  $("#pane-alarms").classList.remove("editing");
  if (IS_ANDROID) renderAndroidMiniPlayer();
  if (wasOpen && !ringing) {
    const savedRow = $$("#alarm-list .alarm-card-main").find((button) => button.dataset.alarmId === editedId);
    const copyTrigger = wasCopy && !savedId ? savedRow?.closest(".alarm-card")?.querySelector(".alarm-duplicate") : null;
    const emptyCreate = IS_ANDROID ? $("#alarm-list").querySelector(".alarm-empty-create") : null;
    const target = savedId && savedRow ? savedRow : editorReturnFocus?.isConnected && !editorReturnFocus.hidden ? editorReturnFocus
      : copyTrigger || savedRow || emptyCreate || $("#btn-add-alarm");
    target.focus({ preventScroll: true });
  }
  editorReturnFocus = null;
}

// The Android activity checks this before letting Back leave the app. A save
// in progress keeps its editor open, so Back is still consumed in that case.
function handleAndroidBack() {
  if (!IS_ANDROID) return false;
  if ($("#al-name-dialog").open) {
    closeAlarmNameDialog();
    return true;
  }
  if (!$("#alarm-editor").classList.contains("hidden")) {
    closeAlarmEditor();
    return true;
  }
  if (!$("#station-editor").classList.contains("hidden")) {
    closeStationEditor();
    return true;
  }
  if (currentPane() === "player" && androidPlayerReturnPane) {
    const pane = androidPlayerReturnPane;
    androidPlayerReturnPane = null;
    androidNavigateToPane?.(pane);
    return true;
  }
  return false;
}

if (IS_ANDROID) window.__aerowaveHandleAndroidBack = handleAndroidBack;

function readAlarmEditor() {
  if (IS_ANDROID && androidAlarmDraftStale) {
    return { error: "This alarm changed on Android while its editor was open. Cancel and reopen it to review the current alarm before saving or turning it on.", field: null };
  }
  if (editorPendingTime === editorTimeRequest && editorPendingTime !== 0) {
    return { error: "Wait for the alarm time to finish updating.", field: null };
  }
  const parsed = IS_ANDROID ? { ok: true, ...readEditorTime() } : validateEditorTime();
  if (!parsed.ok) return { error: parsed.error, field: parsed.field };
  const { hour, minute } = parsed;
  let source;
  if (editorKind === "station") {
    const id = $("#al-station").value;
    if (!id) return { error: "Add a station first, or point the alarm at a folder.", field: "#al-station" };
    source = { kind: "station", stationId: id };
  } else if (editorKind === "folder") {
    if (!editorFolder) return { error: "Choose a folder first.", field: "#al-folderbtn" };
    source = { kind: "folder", path: editorFolder };
  } else {
    return { error: "Pick a station or a folder.", field: null };
  }
  return {
    alarm: {
      id: alarmDraftId || newId(),
      ...(alarmDraftRevision !== null ? { armingRevision: alarmDraftRevision } : {}),
      label: $("#al-label").value.trim(),
      hour,
      minute,
      days: sortCopy(editorDays, (a, b) => a - b),
      enabled: alarmDraftEnabled,
      source,
      volume: Number($("#al-volume").value) / 100,
      fadeSecs: +$("#al-fade").value,
      snoozeMins: +$("#al-snooze").value,
      autoStopMins: +$("#al-autostop").value,
      autoSnoozes: +$("#al-autosnooze").value,
    },
  };
}

function reportAlarmEditorError(result, { focus = false } = {}) {
  if (result.field === "#al-hour" || result.field === "#al-minute") {
    showAlarmTimeError({ field: result.field, error: result.error });
  } else {
    setAlarmFieldValidity("#al-station", result.field === "#al-station");
    const note = $("#al-sourcenote");
    note.className = "editor-note bad";
    note.textContent = result.error;
  }
  if (focus) {
    const target = result.field ? $(result.field) : ($("#al-save") || $("#al-cancel"));
    if (result.field) {
      target?.focus?.();
      target?.scrollIntoView?.({ block: "nearest" });
    } else {
      target?.focus?.({ preventScroll: true });
    }
  }
}

// --------------------------------------------------------- sleep timer ---

let sleepSnapshot = { revision: -1, timer: null, outcome: null, error: null };
let androidSleepSampleAt = 0;
let desktopSleepSampleAt = 0;
let sleepFading = false;
let powerFocusBefore = null;
let sleepRequest = 0;
let powerStatus = null;
let powerWakeTime = null;
let powerStatusRequest = 0;
const sleepActionLabel = (action) => ({ stop: "Stop audio", sleep: "Sleep PC", shutdown: "Shut down PC" }[action] || "Stop audio");
/**
 * How long the sound takes to go. It is subtracted from the time left rather
 * than added to it: a thirty-minute timer should be silent at thirty minutes,
 * not just starting to think about it.
 */
const SLEEP_FADE_SECS = 20;

function sleepTimeLeft(timer, pending = false) {
  const remaining = pending ? timer.executeRemainingMs : timer.remainingMs;
  if (Number.isFinite(remaining)) {
    const sampledAt = IS_ANDROID ? androidSleepSampleAt : desktopSleepSampleAt;
    return remaining - (performance.now() - sampledAt);
  }
  return (pending ? timer.executeAtMs : timer.endsAtMs) - Date.now();
}

/** Put the volume back, if the timer had already started taking it away. */
function endSleepFade() {
  if (!sleepFading) return;
  sleepFading = false;
  clearInterval(player.fadeTimer);
  player.fadeTimer = null;
  if (player.playing) audio.volume = player.target;
}

function closePowerCountdown(restoreFocus = true) {
  const dialog = $("#power-countdown");
  if (!dialog.open) return;
  $("#power-announce").textContent = "";
  dialog.close();
  if (restoreFocus && !ringing && powerFocusBefore?.isConnected) powerFocusBefore.focus();
  powerFocusBefore = null;
}

function renderSleepTimer() {
  const timer = sleepSnapshot.timer;
  const pending = timer?.executeAtMs != null;
  // Reassigning unchanged button states makes WebKitGTK restyle the player
  // every second, stalling the orb even with the timer off.
  $$("#sleep-chips .chip").forEach((chip) => {
    const on = +chip.dataset.mins === (timer?.minutes || 0);
    const disabled = !!ringing && +chip.dataset.mins > 0;
    if (chip.classList.contains("on") !== on) chip.classList.toggle("on", on);
    if (chip.getAttribute("aria-pressed") !== String(on)) chip.setAttribute("aria-pressed", String(on));
    if (chip.disabled !== disabled) chip.disabled = disabled;
  });
  const hint = IS_ANDROID
    ? (timer
      ? "Audio fades out before the timer ends, even with the screen locked. Choose minutes to restart, or Off to cancel."
      : "Play a station, then choose when to stop. Works with the screen locked.")
    : (timer
      ? "This timer: " + sleepActionLabel(timer.action) + ". Choose minutes again to restart with the selected action."
      : "Choose what happens, then set the minutes.");
  if ($("#sleep-hint").textContent !== hint) $("#sleep-hint").textContent = hint;
  if (!timer) {
    if ($("#sleep-left").textContent) $("#sleep-left").textContent = "";
    closePowerCountdown();
    return;
  }
  if (pending) {
    const left = Math.max(0, Math.ceil(sleepTimeLeft(timer, true) / 1000));
    const label = sleepActionLabel(timer.action) + " · " + left + "s";
    const title = timer.action === "shutdown" ? "This PC will shut down" : "This PC will sleep";
    if ($("#sleep-left").textContent !== label) $("#sleep-left").textContent = label;
    if ($("#power-title").textContent !== title) $("#power-title").textContent = title;
    if ($("#power-seconds").textContent !== left + "s") $("#power-seconds").textContent = left + "s";
    const hideWakeWarning = timer.action !== "sleep" ||
      (state.settings.wakeForAlarms !== false && powerStatus?.wakeSupported === true && powerStatus.wakeAllowed === true && !powerStatus.error);
    $("#power-wake-warning").hidden = hideWakeWarning;
    const dialog = $("#power-countdown");
    dialog.setAttribute("aria-describedby", hideWakeWarning ? "power-description" : "power-description power-wake-warning");
    if (!ringing && !dialog.open) {
      powerFocusBefore = document.activeElement;
      $("#power-error").textContent = "";
      $("#power-error").hidden = true;
      $("#power-error").classList.add("hidden");
      dialog.showModal();
      $("#power-cancel").focus();
      refreshPowerStatus();
      const announcement = sleepActionLabel(timer.action) + " in " + left + " seconds. Cancel or press Escape to keep this PC on.";
      $("#power-announce").textContent = announcement;
      say(announcement);
    }
    return;
  }
  closePowerCountdown();
  const left = sleepTimeLeft(timer);
  const label = left > 0 ? fmtDuration(left / 1000) + " left" : "Finishing…";
  if ($("#sleep-left").textContent !== label) $("#sleep-left").textContent = label;
  // Fade out over whatever is actually left rather than a fixed twenty
  // seconds, so a tick that arrives late - the window was hidden, and
  // WebView2 throttles timers there - still lands on silence at zero.
  if (!IS_ANDROID && !sleepFading && !ringing && player.playing && left > 0 && left <= SLEEP_FADE_SECS * 1000) {
    sleepFading = true;
    fadeOut(Math.max(1, left / 1000), () => performance.now());
  }
}

function applySleepSnapshot(snapshot) {
  // Events and command replies may cross in flight. Only the backend advances the
  // timer, and an older reply must never bring a cancelled power action back.
  if (!snapshot || snapshot.revision < sleepSnapshot.revision) return;
  if (snapshot.revision === sleepSnapshot.revision) {
    if (IS_ANDROID) {
      sleepSnapshot = snapshot;
      androidSleepSampleAt = performance.now();
      renderSleepTimer();
    } else if (Number.isFinite(snapshot.sampledAtMs) &&
        (!Number.isFinite(sleepSnapshot.sampledAtMs) || snapshot.sampledAtMs > sleepSnapshot.sampledAtMs)) {
      sleepSnapshot = snapshot;
      desktopSleepSampleAt = performance.now();
      renderSleepTimer();
    }
    return;
  }
  const previous = sleepSnapshot.timer;
  sleepSnapshot = snapshot;
  if (IS_ANDROID) androidSleepSampleAt = performance.now();
  else desktopSleepSampleAt = performance.now();
  const timer = snapshot.timer;
  // A new revision changes the timer. A fresh sample at the same revision can
  // change its wall-clock projection without changing the actual deadline.
  endSleepFade();
  if (!IS_ANDROID && !ringing && ((timer?.executeAtMs != null && previous?.executeAtMs == null) || snapshot.outcome === "finished")) {
    sleepFading = false;
    stopPlayback();
  }
  renderSleepTimer();
  if (snapshot.error) say(snapshot.error, "bad", true);
  else if (snapshot.outcome === "finished" && !ringing) say("sleep timer — goodnight");
}

async function setSleep(minutes) {
  if (minutes > 0 && ringing) {
    say("Dismiss or snooze the alarm before setting a sleep timer.");
    return;
  }
  const request = ++sleepRequest;
  const action = IS_ANDROID ? "stop" : $("#sleep-action").value;
  try {
    const snapshot = IS_ANDROID
      ? await androidCommand(minutes > 0 ? "set_sleep_timer" : "cancel_sleep_timer", minutes > 0 ? { minutes } : undefined)
      : (minutes > 0
        ? await invoke("set_sleep_timer", { minutes, action })
        : await invoke("cancel_sleep_timer"));
    applySleepSnapshot(snapshot);
    if (request === sleepRequest && snapshot.revision === sleepSnapshot.revision && !ringing) {
      say(minutes > 0 ? sleepActionLabel(action) + " in " + minutes + " minutes" : "sleep timer cancelled", "good");
    }
  } catch (error) {
    if (minutes === 0 && $("#power-countdown").open) {
      $("#power-error").textContent = "Could not cancel: " + String(error);
      $("#power-error").hidden = false;
      $("#power-error").classList.remove("hidden");
    }
    say(String(error), "bad", true);
  }
}

function renderPowerStatus() {
  if (!powerStatus) return;
  $("#sleep-action option[value='sleep']").disabled = !powerStatus.sleepSupported;
  $("#sleep-action option[value='shutdown']").disabled = !powerStatus.shutdownSupported;
  const wake = $("[data-setting='wakeForAlarms'] .sw");
  wake.disabled = !powerStatus.wakeSupported;
  const details = [];
  if (state.settings.wakeForAlarms === false) details.push("Wake for alarms is off.");
  if (powerStatus.stayingAwake) {
    details.push("Keeping this PC awake for an active alarm or snooze.");
  }
  if (powerStatus.message) details.push(powerStatus.message);
  if (powerStatus.armedAtMs != null && powerWakeTime && state.settings.wakeForAlarms !== false) {
    const when = powerWakeTime;
    const day = new Date(Date.UTC(when.year, when.month - 1, when.day))
      .toLocaleDateString(undefined, { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
    const confirmed = powerStatus.wakeSupported && powerStatus.wakeAllowed === true;
    details.push((confirmed ? "Wake timer armed for " : "Wake request registered for ") + day + ", " + fmtClock(when, false) + ".");
    if (!confirmed) details.push("Timer registration does not confirm that this PC will wake.");
  }
  if (powerStatus.error) details.push(powerStatus.error);
  const line = $("#power-status");
  line.textContent = details.join(" ") || "Wake status is unavailable.";
  line.classList.toggle("bad", !!powerStatus.error || (state.settings.wakeForAlarms !== false && (!powerStatus.wakeSupported || powerStatus.wakeAllowed !== true)));
}

async function refreshPowerStatus() {
  const request = ++powerStatusRequest;
  try {
    const status = await invoke("power_status");
    if (request !== powerStatusRequest) return;
    // The wake deadline needs the same OS timezone rules as the alarm clock.
    const wakeTime = status?.armedAtMs != null ? await invoke("local_time", { atMs: status.armedAtMs }) : null;
    if (request !== powerStatusRequest) return;
    powerStatus = status;
    powerWakeTime = wakeTime;
    renderPowerStatus();
  } catch (error) {
    if (request !== powerStatusRequest) return;
    powerStatus = null;
    $("#power-status").textContent = "Could not check PC wake support: " + String(error);
    $("#power-status").classList.add("bad");
  }
}

setInterval(() => {
  if (sleepSnapshot.timer) renderSleepTimer();
}, 1000);

// ---------------------------------------------------------------- wiring ---

function wire() {
  window.addEventListener("focus", () => alarmReadiness.expire());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) alarmReadiness.expire();
  });
  if (IS_ANDROID) {
    const refreshNative = () => {
      refreshAndroidPlayback({ allowRestore: true });
      refreshAndroidAlarms();
    };
    window.addEventListener("focus", refreshNative);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshNative();
    });
    $$("[data-android-setting]").forEach(button => button.addEventListener("click", async () => {
      try {
        await androidCommand("open_alarm_settings", { setting: button.dataset.androidSetting });
      } catch (error) { say(String(error), "bad"); }
    }));
    $("#android-permissions-refresh").addEventListener("click", async () => {
      const button = $("#android-permissions-refresh");
      button.disabled = true;
      button.textContent = "Checking…";
      try {
        await refreshAndroidAlarms({ reportError: true, retrySources: true });
        renderAndroidAlarmPermissions();
      } finally {
        button.disabled = false;
        renderAndroidAlarmPermissions();
      }
    });
    $("#android-alarm-log-export").addEventListener("click", exportAndroidAlarmLogs);
    $$("#al-days button").forEach(button => {
      button.setAttribute("aria-label", DAY_NAMES[+button.dataset.day]);
    });
  } else {
    window.addEventListener("focus", refreshPowerStatus);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshPowerStatus();
    });
  }

  $("#ringing").addEventListener("cancel", (event) => {
    event.preventDefault();
  });

  // window controls
  if (appWindow) {
    $("#btn-min").addEventListener("click", () => appWindow.minimize());
    const maximizeButton = $("#btn-max");
    let maximizeStateRequest = 0;
    const syncMaximizeButton = async () => {
      const request = ++maximizeStateRequest;
      try {
        const maximized = await appWindow.isMaximized();
        if (request !== maximizeStateRequest) return;
        const label = maximized ? "Restore" : "Maximise";
        maximizeButton.title = label;
        maximizeButton.setAttribute("aria-label", label);
      } catch (error) {
        console.warn("Could not read window maximize state:", error);
      }
    };
    appWindow.onResized(syncMaximizeButton).catch(error => {
      console.warn("Could not watch window resize events:", error);
    }).then(syncMaximizeButton);
    maximizeButton.addEventListener("click", async () => {
      try {
        await appWindow.toggleMaximize();
      } catch (error) {
        say("Could not change window size: " + String(error), "bad");
      }
      await syncMaximizeButton();
    });
    $("#btn-close").addEventListener("click", () => requestWindowAction("close"));
    $("#btn-quit").addEventListener("click", () => requestWindowAction("quit"));
  }

  // transport
  $("#btn-play").addEventListener("click", IS_ANDROID ? toggleAndroidPlayback : togglePlay);
  if (IS_ANDROID) $("#btn-stop-android").addEventListener("click", () => { if (!ringing) stopPlayback(); });
  $("#btn-prev").addEventListener("click", () => step(-1));
  $("#btn-next").addEventListener("click", () => step(1));

  $("#volume").addEventListener("input", (e) => {
    if (activeWindowActions.size) return;
    const v = +e.target.value;
    syncSlider(e.target, $("#volval"));
    state.settings.volume = v / 100;
    // Apply it always: the slider used to persist a value it refused to act
    // on while an alarm rang, which is the one time you most want it. Cancels
    // any fade-in, which is the point - the user is overriding it.
    clearInterval(player.fadeTimer);
    player.target = v / 100;
    if (IS_ANDROID) {
      const generation = player.nativeGeneration;
      invalidateAndroidStateRequests();
      androidCommand("set_volume", { volume: player.target }).then((nativeState) => {
        if (player.nativeGeneration === generation) applyAndroidPlaybackState(nativeState);
      }).catch((error) => say("Could not change volume: " + String(error), "bad"));
    } else {
      player.pendingFadeSeconds = 0;
      audio.volume = player.target;
    }
    // Carry it into the ring so a later fallback does not snap back.
    if (ringing) {
      ringing.volume = v / 100;
      if (!IS_ANDROID) {
        const ring = ringing;
        invoke("set_emergency_tone_volume", { ...emergencyToneArgs(ring), volume: ring.volume })
          .catch((error) => {
            if (ringing === ring) say("Could not change alarm volume: " + error, "bad");
          });
      }
    }
    saveSettings(null, "volume");
  });

  $$("#sleep-chips .chip").forEach((chip) =>
    chip.addEventListener("click", () => setSleep(+chip.dataset.mins))
  );
  if (!IS_ANDROID) {
    $("#sleep-action").addEventListener("change", () => {
      if (activeWindowActions.size) return;
      state.settings.sleepTimerAction = $("#sleep-action").value;
      saveSettings(null, "sleepTimerAction");
      renderSleepTimer();
    });
    $("#power-cancel").addEventListener("click", () => setSleep(0));
    $("#power-countdown").addEventListener("cancel", (event) => {
      event.preventDefault();
      setSleep(0);
    });
  }

  // tabs
  $("#backup-export").addEventListener("click", exportSetup);
  $("#backup-import").addEventListener("click", () => previewSetupRestore());
  $("#backup-previous").addEventListener("click", () => previewSetupRestore(true));
  $("#backup-restore").addEventListener("click", restoreSetup);
  $("#backup-cancel").addEventListener("click", cancelSetupRestore);
  $("#backup-preview").addEventListener("cancel", (event) => {
    event.preventDefault();
    cancelSetupRestore();
  });
  if (IS_ANDROID) $$(".settings-category").forEach((category) => { category.open = false; });
  const tabs = $$(".tab");
  const activateTab = (tab) => {
      if (IS_ANDROID) {
        dismissAndroidKeyboard();
        tab.focus({ preventScroll: true });
      }
      $$(".tab").forEach((t) => {
        t.classList.toggle("on", t === tab);
        t.setAttribute("aria-selected", String(t === tab));
        t.tabIndex = t === tab ? 0 : -1;
      });
      const pane = tab.dataset.pane;
      $$(".pane").forEach((p) => {
        const active = p.id === "pane-" + pane;
        p.classList.toggle("on", active);
        p.hidden = !active;
      });
      window.aerowaveOrb?.syncVisibility?.();
      if (IS_WINDOWS_DESKTOP && pane === "radio") revisitPlayingArtwork();
      if (IS_ANDROID) {
        if (pane !== "player") androidPlayerReturnPane = null;
        renderAndroidMiniPlayer();
      }
      if (pane === "alarms") {
        if (IS_ANDROID) refreshAndroidAlarms();
        else {
          refreshDesktopAlarms().then(refreshNextAlarm).catch(error => say(String(error), "bad"));
          refreshPowerStatus();
        }
      }
      if (pane === "browse") browseFirstLook();
      if (pane === "settings") {
        alarmReadiness.expire();
        if (!IS_ANDROID) refreshPowerStatus();
      }
  };
  $("#readiness-check").addEventListener("click", () => alarmReadiness.refresh());
  $("#readiness-alarm").addEventListener("change", () => alarmReadiness.selectionChanged());
  $("#btn-alarm-readiness").addEventListener("click", () => {
    activateTab($("#tab-settings"));
    $("#readiness-heading").focus({ preventScroll: true });
    $("#readiness-panel").scrollIntoView({ block: "start" });
    alarmReadiness.refresh();
  });
  if (IS_ANDROID) {
    androidNavigateToPane = (pane) => activateTab($("#tab-" + pane));
    $("#mini-open").addEventListener("click", () => {
      androidPlayerReturnPane = currentPane();
      activateTab($("#tab-player"));
    });
    $("#mini-toggle").addEventListener("click", () => {
      if (player.source) toggleAndroidPlayback();
    });
  }
  tabs.forEach((tab, index) => {
    tab.tabIndex = tab.classList.contains("on") ? 0 : -1;
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : event.key === "ArrowRight" ? (index + 1) % tabs.length
        : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : null;
      if (next == null) return;
      event.preventDefault();
      event.stopPropagation();
      activateTab(tabs[next]);
      tabs[next].focus({ preventScroll: true });
    });
  });
  // stations
  $("#station-filter").addEventListener("input", renderStations);
  $("#station-filter").addEventListener("keydown", (event) => {
    if (IS_ANDROID && event.key === "Enter") {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      dismissAndroidKeyboard();
    }
  });
  $("#station-sort").addEventListener("change", renderStations);
  $("#station-all").addEventListener("click", () => { stationFavoritesOnly = false; stationRecentOnly = false; renderStations(); });
  $("#station-favorites").addEventListener("click", () => {
    if (IS_ANDROID) return;
    stationFavoritesOnly = true;
    stationRecentOnly = false;
    renderStations();
  });
  $("#station-recent").addEventListener("click", () => { stationFavoritesOnly = false; stationRecentOnly = true; renderStations(); });
  wireStationDragging();
  $("#station-reset").addEventListener("click", resetStationFilters);
  $("#btn-discover-stations").addEventListener("click", () => {
    $("#tab-browse").click();
    if (!IS_ANDROID) $("#browse-query").focus();
  });
  $("#btn-add-station").addEventListener("click", () => openStationEditor(null));
  $("#st-cancel").addEventListener("click", closeStationEditor);

  $("#station-editor").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!stationDraftId || stationEditorSaving || setupRestorePending) return;
    const name = $("#st-name").value.trim();
    const url = $("#st-url").value.trim();
    if (!name) {
      const note = $("#st-note");
      note.textContent = "Enter a station name.";
      note.className = "editor-note bad";
      setStationFieldValidity("#st-name", true);
      setStationFieldValidity("#st-url", false, "st-url-hint");
      $("#st-name").focus();
      return;
    }
    setStationFieldValidity("#st-name", false);
    const urlError = validateStationUrl(url);
    if (urlError) {
      const note = $("#st-note");
      note.textContent = urlError;
      note.className = "editor-note bad";
      setStationFieldValidity("#st-url", true, "st-url-hint");
      $("#st-url").focus();
      return;
    }
    setStationFieldValidity("#st-url", false, "st-url-hint");
    const changes = { name, url, tag: $("#st-tag").value.trim() };
    if (!editingStation) changes.favorite = false;
    else if (editingStation.url !== url) {
      Object.assign(changes, { logo: "", artworkUrls: [], hls: false, directoryStreamId: null });
      if (IS_WINDOWS_DESKTOP || editingStation.directoryUuids) changes.directoryUuids = [];
    }
    const rawPos = editingStation && !IS_ANDROID && stationEditorInitialPosition !== null ? $("#st-position").value : "";
    const nextPos = rawPos && rawPos !== stationEditorInitialPosition ? parseInt(rawPos, 10) : NaN;
    const position = Number.isInteger(nextPos) && nextPos >= 0 ? nextPos : null;
    await saveStationEditorChange({ patch: { id: stationDraftId, changes, create: !editingStation }, position }, "station saved");
  });

  $("#st-delete").addEventListener("click", async () => {
    if (!editingStation) return;
    await saveStationEditorChange({ removeId: editingStation.id }, "station deleted");
  });

  $("#st-name").addEventListener("input", () => {
    if ($("#st-name").getAttribute("aria-invalid") === "true" && $("#st-name").value.trim()) {
      setStationFieldValidity("#st-name", false);
      $("#st-note").textContent = "";
      $("#st-note").className = "editor-note";
    }
  });
  $("#st-url").addEventListener("input", () => {
    cancelStationTest();
    if ($("#st-url").getAttribute("aria-invalid") === "true") {
      if (!validateStationUrl($("#st-url").value.trim())) {
        setStationFieldValidity("#st-url", false, "st-url-hint");
        $("#st-note").textContent = "";
        $("#st-note").className = "editor-note";
      }
      return;
    }
    $("#st-note").textContent = "";
    $("#st-note").className = "editor-note";
  });
  $("#st-url").addEventListener("blur", () => {
    const url = $("#st-url").value.trim();
    if (!url) return;
    const urlError = validateStationUrl(url);
    if (urlError) {
      const note = $("#st-note");
      note.textContent = urlError;
      note.className = "editor-note bad";
      setStationFieldValidity("#st-url", true, "st-url-hint");
    }
  });
  $("#st-test").addEventListener("click", async () => {
    if (setupRestorePending) return;
    cancelStationTest();
    const url = $("#st-url").value.trim();
    const note = $("#st-note");
    const urlError = validateStationUrl(url);
    if (urlError) {
      note.textContent = urlError;
      note.className = "editor-note bad";
      setStationFieldValidity("#st-url", true, "st-url-hint");
      $("#st-url").focus();
      return;
    }
    setStationFieldValidity("#st-url", false, "st-url-hint");
    const test = new AbortController();
    stationTest = test;
    const stale = () => test.signal.aborted || $("#st-url").value.trim() !== url;
    const deadline = IS_ANDROID ? null : setTimeout(() => {
      if (!stale()) {
        note.className = "editor-note bad";
        note.textContent = "✕ no playable audio within 27s";
        test.abort();
      }
    }, 27000);
    if (deadline != null) {
      test.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    }
    note.className = "editor-note";
    note.textContent = "Connecting…";
    try {
      const skipUrls = [];
      let lastDecodeFailure = "";
      while (!stale()) {
        const info = IS_ANDROID ? await invoke("probe_stream", { url, wantTitle: true })
          : await prepareDesktopStation(url, { quiet: true, skipUrls: [...skipUrls] });
        if (stale()) {
          closePreparedStation(info);
          return;
        }
        const bits = [info.contentType, info.bitrate ? info.bitrate + " kbps" : null, info.name, info.title]
          .filter(Boolean)
          .join("  ·  ");
        const description = bits || displayStationUrl(info.url);
        if (info.warning) {
          closePreparedStation(info);
          note.className = "editor-note bad";
          note.textContent = "⚠ " + info.warning + " — " + description;
          return;
        }
        if (IS_ANDROID) {
          if (!$("#st-name").value.trim() && info.name) $("#st-name").value = info.name;
          note.className = "editor-note good";
          note.textContent = "✓ stream answered" + (info.hls ? " (HLS)" : "") +
            ". Play it to confirm audio on this phone — " + description;
          return;
        }
        note.textContent = "Server answered — checking the player can decode it…";
        const decoded = await canDecode(info.url, info.hls ? 15000 : 9000, {
          hls: !!info.hls,
          source: { kind: "station", url },
          directFallbackAllowed: info.directFallbackAllowed === true,
          relayUrl: info.relayUrl,
          hlsBase: info.hlsBase,
          signal: test.signal,
        });
        if (stale()) return;
        if (decoded.ok) {
          if (!$("#st-name").value.trim() && info.name) $("#st-name").value = info.name;
          note.className = "editor-note good";
          note.textContent = "✓ live and playable" + (info.hls ? " (HLS)" : "") + " — " + description;
          return;
        }
        lastDecodeFailure = decoded.reason;
        const candidate = info.candidateUrl || info.url;
        if (!info.hasAlternates || skipUrls.includes(candidate)) break;
        skipUrls.push(candidate);
      }
      if (!stale()) {
        note.className = "editor-note bad";
        note.textContent = "✕ the server answers but nothing plays: " + lastDecodeFailure;
      }
    } catch (e) {
      if (stale()) return;
      note.className = "editor-note bad";
      note.textContent = "✕ " + e;
    } finally {
      clearTimeout(deadline);
      if (stationTest === test) stationTest = null;
    }
  });

  // browse
  const submitBrowseSearch = () => browseSearch(false, undefined, { refreshFacets: true });
  $("#btn-browse").addEventListener("click", submitBrowseSearch);
  $("#browse-reset").addEventListener("click", clearBrowseFilters);
  $("#browse-query").addEventListener("input", updateBrowseResetVisibility);
  $("#browse-query").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    submitBrowseSearch();
  });
  const browseFiltersToggle = $("#browse-filters-toggle");
  const browseFilterFields = $("#browse-filter-fields");
  browseFilterFields.classList.add("open");
  browseFiltersToggle.setAttribute("aria-expanded", "true");
  if (IS_ANDROID) {
    browseTag = browseTagLabel = "";
    $("#browse-tag").value = "";
  }
  // A choice takes effect at once - an in-flight count reads it when it lands
  // - but the search waits for the dropdown to settle.
  $("#browse-country").addEventListener("change", (e) => {
    browseCountry = e.target.value;
    browseCountryLabel = labelOf(e.target);
    scheduleBrowseSearch();
  });
  $("#browse-tag").addEventListener("change", (e) => {
    if (IS_ANDROID) return;
    browseTag = e.target.value;
    browseTagLabel = labelOf(e.target);
    scheduleBrowseSearch();
  });
  $("#browse-codec").addEventListener("change", (e) => {
    browseCodec = e.target.value;
    scheduleBrowseSearch();
  });
  $("#browse-bitrate").addEventListener("change", (e) => {
    browseBitrate = e.target.value;
    scheduleBrowseSearch();
  });

  // shuffle folder
  $("#btn-pick-folder").addEventListener("click", () => pickSettingsFolder("shuffleFolder", "#folder-path"));
  $("#btn-play-folder").addEventListener("click", async () => {
    await playRandomFromFolder(shuffleFolder());
  });

  $("#btn-pick-backup").addEventListener("click", () => pickSettingsFolder("backupFolder", "#backup-path"));

  // alarms
  $("#btn-add-alarm").addEventListener("click", () => openAlarmEditor(null));
  $("#al-cancel").addEventListener("click", () => closeAlarmEditor());
  if (IS_ANDROID) {
    $("#al-label").readOnly = true;
    $("#al-name-edit").addEventListener("click", openAlarmNameDialog);
    $("#al-name-cancel").addEventListener("click", () => closeAlarmNameDialog());
    $("#al-name-done").addEventListener("click", () => closeAlarmNameDialog(true));
    $("#al-name-input").addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      closeAlarmNameDialog(true);
    });
    $("#al-name-dialog").addEventListener("cancel", (event) => {
      event.preventDefault();
      closeAlarmNameDialog();
    });
  }
  $$("#al-repeat-presets .chip").forEach((button) =>
    button.addEventListener("click", () => setEditorRepeat(button.dataset.repeat))
  );

  $$("#al-days button").forEach((btn) =>
    btn.addEventListener("click", () => {
      ++editorTimeRequest;
      const day = +btn.dataset.day;
      const i = editorDays.indexOf(day);
      if (i >= 0) editorDays.splice(i, 1);
      else editorDays.push(day);
      editorQuickMins = 0; // a repeat is not a span from now either
      syncTimeUi();
    })
  );

  $$(".stepper").forEach((btn) =>
    btn.addEventListener("click", () => {
      const dir = +btn.dataset.dir;
      if (!IS_ANDROID) {
        const check = validateEditorTime();
        if (!check.ok) {
          showAlarmTimeError(check);
          $(check.field).focus();
          $(check.field).scrollIntoView?.({ block: "nearest" });
          return;
        }
        // The hour steps through all twenty-four even when only twelve are on
        // show, so 11 AM steps to 12 PM the way a clock does. The minute wraps
        // inside its own hour rather than carrying, as the spinner always has.
        if (btn.dataset.step === "hour") setEditorTime((check.hour + dir + 24) % 24, check.minute);
        else setEditorTime(check.hour, (check.minute + dir + 60) % 60);
        return;
      }
      const { hour, minute } = readEditorTime();
      if (btn.dataset.step === "hour") setEditorTime((hour + dir + 24) % 24, minute);
      else setEditorTime(hour, (minute + dir + 60) % 60);
    })
  );

  ["al-hour", "al-minute"].forEach((id) => {
    const field = $("#" + id);
    if (IS_ANDROID) {
      field.readOnly = true;
      field.setAttribute("inputmode", "none");
    }
    field.addEventListener("input", () => {
      ++editorTimeRequest;
      editorQuickMins = 0; // a typed time is no longer a span from now
      if (!IS_ANDROID && ($("#al-hour").getAttribute("aria-invalid") === "true" ||
          $("#al-minute").getAttribute("aria-invalid") === "true")) {
        const check = validateEditorTime();
        if (check.ok) {
          setAlarmFieldValidity("#al-hour", false);
          setAlarmFieldValidity("#al-minute", false);
          setAlarmTimeError("");
        } else if (check.field !== "#" + id) {
          showAlarmTimeError(check);
        }
      }
      syncTimeUi();
    });
    field.addEventListener("blur", () => {
      if (IS_ANDROID) {
        const { hour, minute } = readEditorTime();
        setEditorTime(hour, minute);
        return;
      }
      const check = validateEditorTime();
      if (check.ok) {
        setEditorTime(check.hour, check.minute);
      } else {
        showAlarmTimeError(check);
      }
    });
  });

  $$("#al-meridiem .chip").forEach((btn) =>
    btn.addEventListener("click", () => {
      ++editorTimeRequest;
      editorQuickMins = 0;
      editorPm = btn.dataset.ampm === "pm";
      if (!IS_ANDROID) {
        const check = validateEditorTime();
        if (!check.ok) {
          syncTimeUi();
          showAlarmTimeError(check);
          return;
        }
        setEditorTime((check.hour % 12) + (editorPm ? 12 : 0), check.minute);
        return;
      }
      const { hour, minute } = readEditorTime();
      setEditorTime((hour % 12) + (editorPm ? 12 : 0), minute);
    })
  );

  $$("#al-quick .chip").forEach((chip) =>
    chip.addEventListener("click", () => setEditorTimeIn(+chip.dataset.mins))
  );

  $$("#al-kind .chip").forEach((chip) => chip.addEventListener("click", () => setKind(chip.dataset.kind)));
  $("#al-station").addEventListener("change", () => {
    if ($("#al-station").getAttribute("aria-invalid") === "true" && $("#al-station").value) {
      setAlarmFieldValidity("#al-station", false);
      showAlarmSourceHint();
    }
  });

  $("#al-folderbtn").addEventListener("click", async () => {
    const request = ++editorFolderRequest;
    const epoch = setupRestoreEpoch;
    const current = () => request === editorFolderRequest && epoch === setupRestoreEpoch && !setupRestorePending;
    const info = await folderCommand("pick_folder").catch(error => {
      if (current()) say(String(error), "bad");
      return null;
    });
    if (!info || !current()) return;
    editorFolder = info.path;
    showEditorFolder(info.name);
    const note = $("#al-sourcenote");
    note.className = "editor-note" + (info.count ? "" : " bad");
    note.textContent = info.count
      ? `${info.count} playable file${info.count === 1 ? "" : "s"}${info.sample?.length ? " — e.g. " + info.sample.slice(0, 2).join(", ") : ""}`
      : "No playable audio in that folder — the backup folder would ring instead.";
  });

  $("#al-autostop").addEventListener("change", syncAutoSnooze);
  $("#al-snooze").addEventListener("change", syncAutoSnooze);
  $("#al-autosnooze").addEventListener("change", syncAutoSnooze);

  $("#al-volume").addEventListener("input", (e) => {
    syncSlider(e.target, $("#al-volval"), "%");
  });

  $("#alarm-editor").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (alarmEditorSaving) return;
    const result = readAlarmEditor();
    if (result.error) {
      reportAlarmEditorError(result, { focus: true });
      return;
    }
    clearAlarmFieldValidity();
    const idx = state.alarms.findIndex((a) => a.id === result.alarm.id);
    if (editingAlarm && idx < 0) {
      say("This alarm was removed. Cancel this edit and create a new alarm.", "bad", true);
      return;
    }
    // Keep a new copy out of live state until its save succeeds. The draft's
    // stable id also makes a retry or repeated submit the same alarm.
    const alarms = [...state.alarms];
    if (idx >= 0) alarms[idx] = result.alarm;
    else alarms.push(result.alarm);
    alarmEditorSaving = true;
    $("#alarm-editor").inert = true;
    $("#alarm-editor").setAttribute("aria-busy", "true");
    $("#al-save").textContent = "Saving…";
    $("#al-save").disabled = true;
    let saved;
    try { saved = await saveAlarms(alarms); }
    finally {
      alarmEditorSaving = false;
      $("#alarm-editor").inert = false;
      $("#alarm-editor").removeAttribute("aria-busy");
      $("#al-save").textContent = alarmSaveCaption();
      $("#al-save").disabled = false;
    }
    if (!saved) {
      $("#al-sourcenote").className = "editor-note bad";
      $("#al-sourcenote").textContent = alarmReadbackPending
        ? "The change may have saved. Refresh the alarm list, then review it before trying again."
        : "Could not save. Your draft is still here; try again.";
      $("#al-save").focus({ preventScroll: true });
      return;
    }
    rememberAlarmSetup(result.alarm);
    renderAlarms();
    closeAlarmEditor(result.alarm.id);
    say("alarm saved", "good");
  });

  $("#al-delete").addEventListener("click", async () => {
    if (!editingAlarm || alarmEditorSaving || alarmSavePending || alarmSkipPending ||
        alarmDeletePending || setupRestorePending) return;
    const alarms = state.alarms.filter((a) => a.id !== editingAlarm.id);
    alarmEditorSaving = true;
    $("#alarm-editor").inert = true;
    $("#alarm-editor").setAttribute("aria-busy", "true");
    let saved;
    try { saved = await saveAlarms(alarms); }
    finally {
      alarmEditorSaving = false;
      $("#alarm-editor").inert = false;
      $("#alarm-editor").removeAttribute("aria-busy");
    }
    if (!saved) {
      if (alarmReadbackPending) {
        $("#al-sourcenote").className = "editor-note bad";
        $("#al-sourcenote").textContent = "The deletion may have saved. Refresh the alarm list before trying again.";
      }
      return;
    }
    renderAlarms();
    closeAlarmEditor();
    say("alarm deleted");
  });

  $("#al-test").addEventListener("click", async () => {
    const result = readAlarmEditor();
    if (result.error) {
      reportAlarmEditorError(result, { focus: true });
      return;
    }
    clearAlarmFieldValidity();
    // Deliberately not saved. TEST used to commit the edit so the backend
    // could look the alarm up by id, which armed the edited time the moment
    // the button was pressed and left CANCEL with nothing to undo. The alarm
    // goes over the wire instead, and the stored copy is untouched.
    try {
      if (IS_ANDROID) {
        applyAndroidAlarmState(await androidCommand("test_alarm", { alarm: result.alarm }));
        return;
      }
      const payload = await invoke("test_alarm", { alarm: result.alarm });
      onAlarmFire(payload);
    } catch (e) {
      say(String(e), "bad");
    }
  });

  // ringing overlay
  $("#ring-snooze").addEventListener("click", () => snoozeRing());
  $("#ring-dismiss").addEventListener("click", dismissRing);

  // settings
  $("#storage-retry").addEventListener("click", retrySettingsStorage);
  $("#config-details").addEventListener("toggle", () => {
    if ($("#config-details").open) refreshStorageStatus();
  });
  $$(".settings .row").forEach((row) => {
    row.querySelector(".sw").addEventListener("change", (e) => {
      const sw = e.currentTarget;
      const next = !!sw.checked;
      if (activeWindowActions.size) {
        sw.checked = !next;
        return;
      }
      // The hour field holds 12- or 24-hour digits according to this very
      // setting, so validate the draft in the old reading before switching.
      const clockChange = row.dataset.setting === "clock24h";
      const was = clockChange && alarmEditorOpen() ? validateEditorTime() : null;
      state.settings[row.dataset.setting] = next;
      if (row.dataset.setting === "showMetadata") refreshMetadataPreference();
      if (clockChange) {
        updateEditorClockMode(was);
        tickClock();
        if (!IS_ANDROID) {
          renderAlarms();
          refreshNextAlarm();
        }
      }
      saveSettings(row.dataset.setting === "startWithWindows" ? next : null, row.dataset.setting);
    });
  });

  // keyboard
  wireMediaKeys();

  document.addEventListener("keydown", (e) => {
    if (activeWindowActions.size) return;
    if ($("#backup-preview").open) return;
    if (!ringing && $("#power-countdown").open) return;
    const active = document.activeElement;
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName);
    // Space belongs to whichever control has focus. The exception is a ringing
    // alarm when focus landed on a non-ringing control overnight.
    const onControl = active.closest("button, summary, .row");
    const onRingButton = !!ringing && (active === $("#ring-dismiss") || active === $("#ring-snooze") ||
      (active?.tagName === "BUTTON" && !!active.closest?.(".ringactions")));
    if (e.code === "Space" && ((ringing && !onRingButton) || (!ringing && !typing && !onControl))) {
      e.preventDefault();
      if (ringing) dismissRing();
      else if (IS_ANDROID) toggleAndroidPlayback();
      else togglePlay();
    }
    if (e.key === "Escape") {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (ringing) return; // an alarm should take a deliberate button press
      if (IS_ANDROID && currentPane() === "player" && androidPlayerReturnPane) {
        e.preventDefault();
        handleAndroidBack();
        return;
      }
      if (IS_ANDROID && $("#al-name-dialog").open) {
        e.preventDefault();
        closeAlarmNameDialog();
        return;
      }
      const activePane = $(".pane.on");
      if ((!activePane || activePane.id === "pane-alarms") && !$("#alarm-editor").classList.contains("hidden")) {
        e.preventDefault();
        closeAlarmEditor();
      } else if ((!activePane || activePane.id === "pane-radio") && !$("#station-editor").classList.contains("hidden")) {
        e.preventDefault();
        closeStationEditor();
      }
    }
  });

}

/** Take the version from the bundle rather than hand-editing the titlebar. */
async function showBuildLabel() {
  try {
    const version = await window.__TAURI__.app.getVersion();
    $("#build-label").textContent = (IS_ANDROID ? "Android" : "Radio & alarms") + " · " + version;
  } catch {
    /* the label reads fine without it */
  }
}

/** Portable copies keep their settings beside the exe; say which this is. */
async function showConfigLocation() {
  // A failed settings load starts from defaults. Android's separate native
  // alarm store must keep its saved source metadata until setup is recovered.
  if (IS_ANDROID) configLoadError = "Android settings storage could not be checked";
  try {
    const where = await invoke("config_location");
    configLoadError = where.loadError || null;
    const line = $("#config-where");
    line.textContent = "";
    const label = document.createElement("b");
    label.textContent = IS_ANDROID ? "Android copy. " : where.portable ? "Portable copy. " : "Installed copy. ";
    line.append(label, "Settings: " + where.path);

    if (where.loadError) {
      $("#storage-status").textContent = where.loadError + (IS_ANDROID
        ? " Existing Android alarm sources were kept. Restore a backup or repair settings before changing setup." : "");
      $("#storage-status").hidden = false;
      $("#config-details").open = true;
      say(IS_ANDROID
        ? "Settings could not be loaded. Android alarm sources were kept; restore a backup or repair settings before changing setup."
        : "Settings could not be loaded. The original is protected; see Settings storage.", "bad", true);
    }
  } catch {
    if (IS_ANDROID) {
      $("#config-details").open = true;
      $("#config-where").textContent = configLoadError;
      say("Could not check Android settings. Existing alarm sources were kept; reopen the app or restore a backup before changing setup.", "bad", true);
    }
  }
}

function applyStorageStatus(status) {
  if (!status) return;
  storageStatus = status;
  configLoadError = status.writesBlocked ? status.error || "Settings recovery is needed" : null;
  const line = $("#storage-status");
  line.textContent = status.error || (status.pendingCompletions ? "Saving one-shot completion…" : "");
  line.hidden = !line.textContent;
  $("#storage-retry").hidden = IS_ANDROID || !(status.writesBlocked || status.pendingCompletions);
  $("#storage-retry").textContent = status.writesBlocked ? "Retry reading saved settings" : "Retry saving completion";
  if (status.error) $("#config-details").open = true;
  if (!status.restartSafe && status.pendingCompletions) {
    say(status.error || "One-shot completion is not saved yet. Keep Aerowave open while it retries.", "bad", true);
  }
}

async function refreshStorageStatus() {
  try { applyStorageStatus(await invoke("get_storage_status")); }
  catch (error) {
    $("#storage-status").textContent = "Could not check settings storage: " + error;
    $("#storage-status").hidden = false;
  }
}

async function retrySettingsStorage() {
  if (setupRestorePending || backupBusy || alarmSavePending || alarmSkipPending || alarmEditorSaving) return;
  const recovering = !!configLoadError || !!storageStatus?.writesBlocked;
  if (recovering && ringing) return;
  setupRestorePending = true;
  ++setupRestoreEpoch;
  $("#storage-retry").disabled = true;
  // Discard edits to the temporary defaults before re-reading the protected
  // file. Let already-issued writes settle while the backend still blocks them.
  if (recovering) {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = null;
    settingsDirty = false;
    settingsAutostartIntent = null;
    settingEditRevisions.clear();
  }
  try {
    if (!recovering && !(await flushSettings())) throw new Error("The current settings could not be saved");
    await Promise.all([settingsSaveTail, stationSaveTail]);
    const recovered = await invoke("retry_settings_storage");
    ++settingsRevision;
    ++alarmStateRequest;
    state = recovered;
    await showConfigLocation();
    renderStations();
    refreshBrowseIndicators();
    renderSettings();
    renderAlarms();
    refreshNextAlarm();
    refreshFolderLabels();
    if (!IS_ANDROID) refreshPowerStatus();
    say(recovering ? "Saved settings recovered" : "One-shot completion saved", "good");
  } catch (error) {
    say("Settings recovery is still blocked: " + error, "bad", true);
  } finally {
    ++setupRestoreEpoch;
    setupRestorePending = false;
    $("#storage-retry").disabled = false;
    await refreshStorageStatus();
  }
}

// ----------------------------------------------------------------- boot ---

async function boot() {
  if (!IS_ANDROID) {
    await listen("window-action-requested", (event) => handleWindowAction(event.payload));
    watchVisualVisibility();
  }
  await tickClock();
  // Saving an alarm can return before Windows finishes updating its timer.
  // Subscribe before the initial query so that completion cannot leave it stale.
  if (!IS_ANDROID) await listen("power-status-updated", () => refreshPowerStatus());
  wire();
  setInterval(tickClock, 1000);
  if (!IS_ANDROID) {
    setInterval(refreshNextAlarm, 20000);
    // AC/battery and Windows power-policy changes do not edit our saved settings.
    setInterval(refreshPowerStatus, 20000);
  }

  await showConfigLocation();
  await listen("storage-status-updated", (event) => event.payload
    ? applyStorageStatus(event.payload) : refreshStorageStatus());
  await refreshStorageStatus();
  await loadState();

  await listen("icy-title", (event) => onStreamTitle(event.payload));
  if (!IS_ANDROID) await listen("relay-source", (event) => onRelaySource(event.payload));
  await listen("settings-updated", () => loadState().catch((e) => say(String(e), "bad")));

  if (IS_ANDROID) {
    await refreshAndroidPlayback({ allowRestore: true });
    renderAndroidMiniPlayer();
    startAndroidStateSync();
    showBuildLabel();
    if (!configLoadError) say(player.source ? "Background playback restored" : "Ready to listen", "good");
    return;
  }

  await listen("alarm-fire", (event) => onAlarmFire(event.payload));
  await listen("alarms-updated", async () => {
    try {
      await refreshDesktopAlarms();
      refreshNextAlarm();
      refreshPowerStatus();
    } catch (e) {
      say(String(e), "bad");
    }
  });
  await listen("tray-stop", () => {
    if (ringing) dismissRing();
    else stopPlayback();
  });

  // The scheduler was already ticking while this page loaded. An alarm that
  // fired in that gap emitted to nobody and will not retry, and it left the
  // window pinned above everything - so ask, rather than trust the timing.
  try {
    const pending = await invoke("pending_alarm");
    if (pending) onAlarmFire(pending);
  } catch {
    /* nothing ringing, or the backend is not up yet */
  }

  showBuildLabel();
  if (!configLoadError) say("Ready to listen", "good");

  await listen("sleep-timer-updated", (event) => applySleepSnapshot(event.payload));
  try {
    applySleepSnapshot(await invoke("get_sleep_timer"));
  } catch (e) {
    say("Could not read the sleep timer: " + String(e), "bad", true);
  }
}

boot().catch((e) => {
  const pre = document.createElement("pre");
  pre.className = "boot-error";
  pre.textContent = "Aerowave failed to start:\n\n" + String(e);
  document.body.replaceChildren(pre);
});
