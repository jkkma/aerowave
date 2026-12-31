package com.aerowave.audio

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.webkit.WebView
import android.view.View
import android.view.WindowManager
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

private const val NOTIFICATIONS_PERMISSION = "notifications"

@InvokeArg
class PlayArgs {
  lateinit var url: String
  lateinit var sourceUrl: String
  var stationUrl: String? = null
  lateinit var title: String
  var stationId: String? = null
  var volume: Double = 1.0
  var generation: Long = 0
  var isHls: Boolean = false
  var showMetadata: Boolean = true
  var artworkDataUrl: String? = null
  var sleepRevision: Long? = null
  var sourceFolder: String? = null
  var backupFolder: String? = null

  internal fun toRequest(): PlayRequest = PlayRequest(
    url = url,
    sourceUrl = sourceUrl,
    stationUrl = stationUrl,
    title = title,
    stationId = stationId,
    volume = volume.coerceIn(0.0, 1.0).toFloat(),
    generation = generation,
    isHls = isHls,
    showMetadata = showMetadata,
    artworkDataUrl = PlaybackArtworkValidator.parse(artworkDataUrl)?.dataUrl,
    sleepRevision = sleepRevision,
    sourceFolder = sourceFolder,
    backupFolder = backupFolder,
  )
}

@InvokeArg
class SetVolumeArgs {
  var volume: Double = 1.0
}

@InvokeArg
class SetPlayerFullscreenArgs {
  var enabled: Boolean = false
}

@InvokeArg
class ArtworkArgs {
  var generation: Long = 0
  lateinit var sourceUrl: String
  var artworkDataUrl: String? = null
}

@InvokeArg
class MetadataEnabledArgs {
  var generation: Long = 0
  lateinit var sourceUrl: String
  var enabled: Boolean = true
}

@InvokeArg
class StreamTitleArgs {
  lateinit var sourceUrl: String
  var title: String = ""
}

@InvokeArg
class SleepTimerArgs {
  var minutes: Int = 0
}

@InvokeArg
class SyncAlarmsArgs {
  var alarmsJson: String? = null
  var expectedRevision: Long? = null
  lateinit var stationsJson: String
  var backupFolder: String? = null
  var backupRestore: Boolean = false
  var rawRecoveryName: String? = null
}

private class BackupRestoreRejected(cause: Exception) : Exception(cause.message, cause)

@InvokeArg
class SaveBackupFileArgs { lateinit var content: String }

@InvokeArg
class SaveRecoveryFileArgs { lateinit var name: String }

@InvokeArg
class AlarmIdArgs {
  lateinit var id: String
  var occurrenceId: String? = null
}

@InvokeArg
class SkipAlarmArgs {
  lateinit var id: String
  var skip: Boolean = false
  var expectedAtMs: Long = -1
  var expectedRevision: Long? = null
}

@InvokeArg
class TestAlarmArgs { lateinit var alarmJson: String }

@InvokeArg
class AlarmSettingsArgs { lateinit var setting: String }

@TauriPlugin(
  permissions = [
    Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = NOTIFICATIONS_PERMISSION),
  ],
)
class AndroidAudioPlugin(private val activity: Activity) : Plugin(activity) {
  private var latestRequestedGeneration: Long? = null
  private var alarmLogExportPending = false
  private var alarmLogExportName = "Aerowave-alarm-logs.jsonl"

  override fun load(webView: WebView) {
    super.load(webView)
    AlarmEventLog.recordSystemContext(activity, "app.plugin_load")
    try {
      AndroidAlarmScheduler.reconcileOnStartup(activity)
    } catch (error: Exception) {
      AlarmEventLog.record(activity, "plugin.alarm_startup_reconciliation_failed", error = error)
    }
    // A recreated WebView starts in the ordinary window layout even if the
    // previous page left the main activity in immersive mode.
    activity.runOnUiThread {
      if (!activity.isFinishing && !activity.isDestroyed) applyPlayerFullscreen(false)
    }
    val restoredFromPreviousProcess = AudioStateStore.restoredFromPreviousProcess(activity)
    val stale = AudioStateStore.snapshot(activity)
    if (restoredFromPreviousProcess &&
      !PlaybackService.isRunning() &&
      !stale.isHls &&
      NetworkGuard.isLoopbackUrl(stale.playableUrl)
    ) {
      AudioStateStore.update(activity) {
        it.copy(status = STATUS_PAUSED, playableUrl = "", error = null)
      }
      return
    }
    if (!PlaybackService.isRunning() &&
      (stale.status == STATUS_PLAYING || stale.status == STATUS_BUFFERING)
    ) {
      AudioStateStore.update(activity) { it.copy(status = STATUS_PAUSED, error = null) }
    }
  }

  @Command
  fun play(invoke: Invoke) {
    if (rejectWhileAlarmRings(invoke)) return
    try {
      val request = invoke.parseArgs(PlayArgs::class.java).toRequest()
      validatePlayRequest(request)
      latestRequestedGeneration = request.generation
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        getPermissionState(NOTIFICATIONS_PERMISSION) != PermissionState.GRANTED
      ) {
        requestPermissionForAlias(NOTIFICATIONS_PERMISSION, invoke, "notificationPermissionResult")
        return
      }
      dispatchPlay(invoke, request)
    } catch (error: Exception) {
      failPlay(invoke, error)
    }
  }

  @PermissionCallback
  private fun notificationPermissionResult(invoke: Invoke) {
    // Android permits media foreground services when the user declines this
    // permission, but keeps their notification out of the notification drawer.
    try {
      if (rejectWhileAlarmRings(invoke)) return
      val request = invoke.parseArgs(PlayArgs::class.java).toRequest()
      if (latestRequestedGeneration != request.generation) {
        invoke.resolve(AudioStateStore.snapshot(activity).toJsObject())
        return
      }
      dispatchPlay(invoke, request)
    } catch (error: Exception) {
      failPlay(invoke, error)
    }
  }

  private fun dispatchPlay(invoke: Invoke, request: PlayRequest) {
    if (rejectWhileAlarmRings(invoke)) return
    PlaybackService.play(activity, request,
      onState = { state -> invoke.resolve(state.toJsObject()) },
      onError = { error -> failPlay(invoke, error) },
    )
  }

  private fun failPlay(invoke: Invoke, error: Exception) {
    AudioStateStore.update(activity) {
      it.copy(status = STATUS_ERROR, error = error.message ?: "Unable to start playback")
    }
    invoke.reject(error.message ?: "Unable to start playback")
  }

  private fun validatePlayRequest(request: PlayRequest) {
    val uri = Uri.parse(request.url)
    if (uri.scheme == "content") {
      require(request.sourceFolder != null) { "A document track must include its source folder" }
      // Tracks enter through randomTrack, which performs the provider and
      // subtree checks off the UI thread. Media3 reopens the persisted URI;
      // recovery scans validate any replacement on PlaybackService's worker.
    } else {
      NetworkGuard.validateInitialUrl(request.url, allowLoopback = !request.isHls)
    }
  }

  @Command
  fun pause(invoke: Invoke) {
    latestRequestedGeneration = null
    PlaybackService.pause(activity) { state ->
      invoke.resolve(state.toJsObject())
    }
  }

  @Command
  fun resume(invoke: Invoke) {
    if (rejectWhileAlarmRings(invoke)) return
    try {
      val state = AudioStateStore.snapshot(activity)
      val request = state.requestOrNull()
      if (request == null) {
        invoke.resolve(state.toJsObject())
        return
      }
      validatePlayRequest(request)
      val buffering = AudioStateStore.update(activity) {
        it.copy(status = STATUS_BUFFERING, error = null)
      }
      ContextCompat.startForegroundService(
        activity,
        PlaybackService.intentFor(activity, PlaybackService.ACTION_RESUME),
      )
      invoke.resolve(buffering.toJsObject())
    } catch (error: Exception) {
      val failed = AudioStateStore.update(activity) {
        it.copy(status = STATUS_ERROR, error = error.message ?: "Unable to resume playback")
      }
      invoke.resolve(failed.toJsObject())
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    latestRequestedGeneration = null
    PlaybackService.stop(activity) { state ->
      invoke.resolve(state.toJsObject())
    }
  }

  @Command
  fun getState(invoke: Invoke) {
    PlaybackService.snapshot(activity) { state ->
      invoke.resolve(state.toJsObject())
    }
  }

  @Command
  fun setVolume(invoke: Invoke) {
    val volume = invoke.parseArgs(SetVolumeArgs::class.java).volume.coerceIn(0.0, 1.0).toFloat()
    AlarmPlaybackService.setVolume(volume)
    PlaybackService.setVolume(activity, volume) { state ->
      invoke.resolve(state.toJsObject())
    }
  }

  @Command
  fun setPlayerFullscreen(invoke: Invoke) {
    try {
      val enabled = invoke.parseArgs(SetPlayerFullscreenArgs::class.java).enabled
      activity.runOnUiThread {
        try {
          if (activity.isFinishing || activity.isDestroyed || !applyPlayerFullscreen(enabled)) {
            invoke.reject("Player window is not available")
          } else {
            invoke.resolve()
          }
        } catch (error: Exception) {
          invoke.reject(error.message ?: "Unable to change player fullscreen")
        }
      }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to change player fullscreen")
    }
  }

  private fun applyPlayerFullscreen(enabled: Boolean): Boolean {
    val content = activity.findViewById<View>(android.R.id.content) ?: return false
    WindowInsetsControllerCompat(activity.window, content).apply {
      systemBarsBehavior = if (enabled) {
        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      } else {
        WindowInsetsControllerCompat.BEHAVIOR_DEFAULT
      }
      if (enabled) hide(WindowInsetsCompat.Type.systemBars())
      else show(WindowInsetsCompat.Type.systemBars())
    }
    ViewCompat.requestApplyInsets(content)
    return true
  }

  @Command
  fun updateArtwork(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ArtworkArgs::class.java)
      val artwork = PlaybackArtworkValidator.parse(args.artworkDataUrl)
      PlaybackService.updateArtwork(
        activity,
        args.generation,
        args.sourceUrl,
        artwork,
      ) { state -> invoke.resolve(state.toJsObject()) }
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to update Android artwork")
    }
  }

  @Command
  fun setMetadataEnabled(invoke: Invoke) {
    val args = invoke.parseArgs(MetadataEnabledArgs::class.java)
    PlaybackService.setMetadataEnabled(
      activity,
      args.generation,
      args.sourceUrl,
      args.enabled,
    ) { state -> invoke.resolve(state.toJsObject()) }
  }

  @Command
  fun updateStreamTitle(invoke: Invoke) {
    val args = invoke.parseArgs(StreamTitleArgs::class.java)
    PlaybackService.updateStreamTitle(activity, args.sourceUrl, args.title) { state ->
      invoke.resolve(state.toJsObject())
    }
  }

  @Command
  fun setSleepTimer(invoke: Invoke) {
    if (rejectWhileAlarmRings(invoke)) return
    val minutes = invoke.parseArgs(SleepTimerArgs::class.java).minutes
    PlaybackService.setSleepTimer(
      activity,
      minutes,
      onSuccess = { state -> invoke.resolve(state.sleepTimer.toJsObject()) },
      onError = invoke::reject,
    )
  }

  @Command
  fun cancelSleepTimer(invoke: Invoke) {
    PlaybackService.cancelSleepTimer(activity) { state ->
      invoke.resolve(state.sleepTimer.toJsObject())
    }
  }

  @Command
  fun getSleepTimer(invoke: Invoke) {
    PlaybackService.snapshot(activity) { state ->
      invoke.resolve(state.sleepTimer.toJsObject())
    }
  }

  private fun rejectWhileAlarmRings(invoke: Invoke): Boolean {
    if (!AlarmPlaybackService.isRinging() && AlarmStateStore.snapshot(activity).ringing == null) {
      return false
    }
    invoke.reject("Dismiss or snooze the ringing alarm before starting regular playback")
    return true
  }

  @Command
  fun syncAlarms(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SyncAlarmsArgs::class.java)
      val stations = JSONArray(args.stationsJson).mapObjects(::stationFromJson)
      val incoming = args.alarmsJson?.let { JSONArray(it).mapObjects(::alarmFromJson) }
      if (incoming != null) {
        require(incoming.map { it.id }.distinct().size == incoming.size) { "Alarm ids must be unique" }
      }
      val transform: (PersistedAlarmState) -> PersistedAlarmState = { old ->
        if (!old.initialized && old.error != null) {
          throw IllegalStateException(old.error)
        }
        if (args.expectedRevision != null &&
          old.revision != args.expectedRevision
        ) {
          throw IllegalStateException("Alarms changed on Android; refresh and try again")
        }
        val synced = incoming?.let { AlarmStateTransitions.syncSchedules(old, it) } ?: old
        synced.copy(
          initialized = old.initialized || incoming != null,
          revision = old.revision + 1,
          stations = stations,
          backupFolder = args.backupFolder,
          error = null,
        )
      }
      val repairClocks = AlarmStateStore.snapshot(activity).let { it.initialized && it.error != null }
      val result = if (incoming != null || repairClocks) AndroidAlarmScheduler.rebuild(activity, "sync", transform)
        else AlarmStateStore.update(activity, transform)
      invoke.resolve(result.toAlarmJsObject(activity))
    } catch (error: Exception) {
      AlarmEventLog.record(activity, "plugin.sync_alarms_failed", error = error)
      invoke.reject(error.message ?: "Unable to save Android alarms")
    }
  }

  @Command
  fun restoreAlarms(invoke: Invoke) {
    var backupRestore = false
    try {
      val args = invoke.parseArgs(SyncAlarmsArgs::class.java)
      backupRestore = args.backupRestore
      val (incoming, stations) = try {
        val definitions = args.alarmsJson?.let { JSONArray(it).mapObjects(::alarmFromJson) }
          ?: throw IllegalArgumentException("Backup must include alarms")
        definitions to JSONArray(args.stationsJson).mapObjects(::stationFromJson)
      } catch (error: Exception) {
        throw BackupRestoreRejected(error)
      }
      var previousAlarmIds: Set<String> = emptySet()
      val archive: ((String) -> Unit)? = args.rawRecoveryName?.takeIf { backupRestore }?.let { name ->
        { raw ->
          try {
            BackupDocuments.preserveNativeRecovery(activity, name, raw)
          } catch (error: Exception) {
            throw BackupRestoreRejected(IllegalStateException("Could not preserve saved Android alarms: ${error.message}", error))
          }
        }
      }
      val changed = AlarmStateStore.updateBeforeCommit(activity, preserveUnreadable = archive) { old ->
        try {
          previousAlarmIds = old.alarms.mapTo(mutableSetOf()) { it.id } +
            old.scheduled.keys + old.snoozes.keys
          AlarmStateTransitions.restore(
            old, incoming, stations, args.backupFolder, args.expectedRevision,
            AlarmPlaybackService.activeOccurrenceId(), archivingUnreadableState = archive != null,
          )
        } catch (error: IllegalArgumentException) {
          throw BackupRestoreRejected(error)
        }
      }
      // The replacement is durable before any old alarm clock is cancelled.
      // A receiver racing this cleanup can no longer claim its old occurrence.
      previousAlarmIds.forEach { AndroidAlarmScheduler.cancelAlarm(activity, it) }
      invoke.resolve(if (backupRestore) JSObject() else changed.toAlarmJsObject(activity))
    } catch (error: Exception) {
      AlarmEventLog.record(activity, "plugin.restore_alarms_failed", error = error)
      val reason = error.message ?: "Unable to restore Android alarms"
      if (backupRestore && error is BackupRestoreRejected) invoke.resolve(JSObject().put("rejected", reason))
      else invoke.reject(reason)
    }
  }

  @Command
  fun getAlarmState(invoke: Invoke) {
    val state = AlarmStateStore.snapshot(activity)
    clearAlarmWindowIfIdle(state)
    invoke.resolve(state.toAlarmJsObject(activity))
  }

  @Command
  fun skipAlarm(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(SkipAlarmArgs::class.java)
      val now = System.currentTimeMillis()
      val changed = AndroidAlarmScheduler.rebuild(activity, "skip") { old ->
        AlarmStateTransitions.skipAlarm(
          old, args.id, args.skip, args.expectedAtMs, args.expectedRevision, now,
        )
      }
      invoke.resolve(changed.toAlarmJsObject(activity))
    } catch (error: Exception) {
      AlarmEventLog.record(activity, "plugin.skip_alarm_failed", error = error)
      invoke.reject(error.message ?: "Unable to change the skipped alarm")
    }
  }

  @Command
  fun snoozeAlarm(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AlarmIdArgs::class.java)
      val ring = requireMatchingRing(args)
      AlarmPlaybackService.stopIfMatching(activity, ring.occurrenceId, true) { state ->
        clearAlarmWindowIfIdle(state)
        invoke.resolve(state.toAlarmJsObject(activity))
      }
    } catch (error: Exception) {
      AlarmEventLog.record(activity, "plugin.snooze_alarm_failed", error = error)
      invoke.reject(error.message ?: "Unable to snooze the alarm")
    }
  }

  @Command
  fun dismissAlarm(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(AlarmIdArgs::class.java)
      val ring = requireMatchingRing(args)
      AlarmPlaybackService.stopIfMatching(activity, ring.occurrenceId, false) { state ->
        clearAlarmWindowIfIdle(state)
        invoke.resolve(state.toAlarmJsObject(activity))
      }
    } catch (error: Exception) {
      AlarmEventLog.record(activity, "plugin.dismiss_alarm_failed", error = error)
      invoke.reject(error.message ?: "Unable to dismiss the alarm")
    }
  }

  @Command
  fun testAlarm(invoke: Invoke) {
    var requestedOccurrence: String? = null
    try {
      val alarm = alarmFromJson(JSONObject(invoke.parseArgs(TestAlarmArgs::class.java).alarmJson))
      require(AlarmStateStore.snapshot(activity).ringing == null) { "Another alarm is already ringing" }
      val now = System.currentTimeMillis()
      val ring = RingingRecord(
        alarm = alarm,
        occurrenceId = "test:${alarm.id}:$now:${UUID.randomUUID()}",
        trigger = "test",
        startedAtMs = now,
        startedElapsedMs = SystemClock.elapsedRealtime(),
      )
      val state = AlarmStateStore.updateBeforeCommit(activity,
        beforeCommit = { _, _ -> AlarmPlaybackService.markPending(ring.occurrenceId) },
        onFailure = { _, _ -> AlarmPlaybackService.clearPending(ring.occurrenceId) },
      ) { old ->
        check(old.initialized || old.error == null) { old.error ?: "Saved Android alarms could not be read" }
        require(old.ringing == null) { "Another alarm is already ringing" }
        old.copy(revision = old.revision + 1, ringing = ring, error = null)
      }
      requestedOccurrence = ring.occurrenceId
      AlarmServiceStarter.start(
        activity,
        AlarmPlaybackService.intentFor(activity, AlarmPlaybackService.ACTION_RING, ring.occurrenceId),
      )
      invoke.resolve(state.toAlarmJsObject(activity))
    } catch (error: Exception) {
      requestedOccurrence?.let { AndroidAlarmScheduler.failedStart(activity, it) }
      AlarmEventLog.record(activity, "plugin.test_alarm_failed", error = error)
      invoke.reject(error.message ?: "Unable to test the alarm")
    }
  }

  @Command
  fun openAlarmSettings(invoke: Invoke) {
    try {
      val setting = invoke.parseArgs(AlarmSettingsArgs::class.java).setting
      val appInfo = alarmSettingsIntent(activity, "appInfo")
      val intent = alarmSettingsIntent(activity, setting)
      try {
        activity.startActivity(intent)
      } catch (error: ActivityNotFoundException) {
        if (setting == "appInfo") throw error
        activity.startActivity(appInfo.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
      invoke.resolve(AlarmStateStore.snapshot(activity).toAlarmJsObject(activity))
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to open Android settings")
    }
  }

  @Command
  fun pickFolder(invoke: Invoke) =
    startActivityForResult(invoke, LibraryCommands.folderPickerIntent(), "pickFolderResult")

  @ActivityCallback
  fun pickFolderResult(invoke: Invoke, result: ActivityResult) =
    LibraryCommands.handleFolderPickerResult(activity, invoke, result)

  @Command
  fun folderInfo(invoke: Invoke) = LibraryCommands.folderInfo(activity, invoke)

  @Command
  fun randomTrack(invoke: Invoke) = LibraryCommands.randomTrack(activity, invoke)

  @Command
  fun readBackupFile(invoke: Invoke) =
    startActivityForResult(invoke, BackupDocuments.openIntent(), "readBackupFileResult")

  @ActivityCallback
  fun readBackupFileResult(invoke: Invoke, result: ActivityResult) =
    BackupDocuments.readResult(activity, invoke, result)

  @Command
  fun saveBackupFile(invoke: Invoke) {
    try {
      BackupDocuments.encodeUtf8(invoke.parseArgs(SaveBackupFileArgs::class.java).content)
      startActivityForResult(invoke, BackupDocuments.createIntent(), "saveBackupFileResult")
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to save backup")
    }
  }

  @ActivityCallback
  fun saveBackupFileResult(invoke: Invoke, result: ActivityResult) {
    try {
      val content = invoke.parseArgs(SaveBackupFileArgs::class.java).content
      BackupDocuments.writeResult(activity, invoke, result, content)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to save backup")
    }
  }

  // Called by the app's Rust Previous setup command, not a plugin IPC command.
  @Command
  fun saveRecoveryFile(invoke: Invoke) {
    try {
      val name = invoke.parseArgs(SaveRecoveryFileArgs::class.java).name
      startActivityForResult(invoke, BackupDocuments.recoveryIntent(activity, name), "saveRecoveryFileResult")
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to save the recovery copy")
    }
  }

  @ActivityCallback
  fun saveRecoveryFileResult(invoke: Invoke, result: ActivityResult) {
    try {
      val name = invoke.parseArgs(SaveRecoveryFileArgs::class.java).name
      BackupDocuments.writeRecoveryResult(activity, invoke, result, name)
    } catch (error: Exception) {
      invoke.reject(error.message ?: "Unable to save the recovery copy")
    }
  }

  @Command
  fun exportAlarmLogs(invoke: Invoke) {
    activity.runOnUiThread {
      if (alarmLogExportPending) {
        invoke.reject("An alarm log export is already open")
        return@runOnUiThread
      }
      if (AlarmLogDocuments.isBusy()) {
        invoke.reject("An earlier alarm log export is still finishing. Try again later.")
        return@runOnUiThread
      }
      alarmLogExportPending = true
      try {
        val intent = AlarmLogDocuments.createIntent()
        alarmLogExportName = intent.getStringExtra(Intent.EXTRA_TITLE) ?: "Aerowave-alarm-logs.jsonl"
        startActivityForResult(invoke, intent, "exportAlarmLogsResult")
      } catch (error: Exception) {
        alarmLogExportPending = false
        AlarmEventLog.record(activity, "logs.export_picker_failed", error = error)
        invoke.reject(error.message ?: "Unable to open the alarm log export")
      }
    }
  }

  @ActivityCallback
  fun exportAlarmLogsResult(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode == Activity.RESULT_CANCELED) {
      alarmLogExportPending = false
      invoke.resolve()
      return
    }
    val request = AlarmLogDocuments.reserve(activity) { saved ->
      activity.runOnUiThread {
        alarmLogExportPending = false
        saved.fold(
          onSuccess = { value ->
            if (value == null) invoke.resolve()
            else invoke.resolve(value.toJsObject())
          },
          onFailure = { error -> invoke.reject(error.message ?: "Unable to export alarm logs") },
        )
      }
    }
    if (request == null) {
      alarmLogExportPending = false
      invoke.reject("An earlier alarm log export is still finishing. Try again later.")
      return
    }
    AlarmLogDocuments.writeResult(activity, result, alarmLogExportName, request)
  }

  private fun requireMatchingRing(args: AlarmIdArgs): RingingRecord {
    val ring = AlarmStateStore.snapshot(activity).ringing
      ?: throw IllegalStateException("That alarm is no longer ringing")
    require(ring.alarm.id == args.id) { "That alarm is no longer ringing" }
    require(args.occurrenceId == null || args.occurrenceId == ring.occurrenceId) {
      "That alarm occurrence is no longer ringing"
    }
    return ring
  }

  private fun clearAlarmWindowIfIdle(state: PersistedAlarmState) {
    if (state.ringing != null) return
    activity.runOnUiThread {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
        activity.setShowWhenLocked(false)
        activity.setTurnScreenOn(false)
      } else {
        @Suppress("DEPRECATION")
        activity.window.clearFlags(
          WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
        )
      }
    }
  }
}

private fun PlaybackSnapshot.toJsObject(): JSObject = JSObject().apply {
  put("status", status)
  put("generation", generation)
  put("sourceUrl", sourceUrl)
  put("stationUrl", stationUrl)
  put("manifestUrl", playableUrl.takeIf { isHls })
  put("title", title)
  put("stationId", stationId)
  put("positionMs", positionMs)
  put("volume", volume.toDouble())
  put("error", error)
  put("trackTitle", trackTitle)
  put("sleepTimer", sleepTimer.toJsObject())
  put("sourceFolder", sourceFolder)
  put("isHls", isHls)
  put("showMetadata", showMetadata)
}

private fun SleepTimerSnapshot.toJsObject(): JSObject = JSObject().apply {
  put("revision", revision)
  put("timer", timer?.toJsObject())
  put("outcome", outcome)
  put("error", error)
}

private fun SleepTimerInfo.toJsObject(): JSObject = JSObject().apply {
  put("minutes", minutes)
  put("action", "stop")
  put("endsAtMs", endsAtMs)
  put("executeAtMs", null)
  put("remainingMs", remainingMs)
}

private fun PersistedAlarmState.toAlarmJsObject(context: Context): JSObject = JSObject().apply {
  put("initialized", initialized)
  put("storageUnreadable", storageUnreadable)
  put("revision", revision)
  put("alarms", JSONArray().also { out -> alarms.forEach { out.put(it.toJson()) } })
  val now = System.currentTimeMillis()
  put("occurrences", JSONArray().also { out -> alarms.forEach { alarm ->
    out.put(JSObject().apply {
      put("alarmId", alarm.id)
      put("nextAtMs", if (alarm.enabled) AlarmSchedule.nextAt(alarm, now) else null)
      put("skippedAtMs", AlarmStateTransitions.skippedAt(alarm, now))
    })
  } })
  val upcoming = (scheduled.values + snoozes.values).minByOrNull { it.atMs }
  put("next", upcoming?.let { occurrence ->
    val alarm = alarms.find { it.id == occurrence.alarmId }
    JSObject().apply {
      put("alarmId", occurrence.alarmId)
      put("label", alarm?.label ?: "")
      put("atMs", occurrence.atMs)
      put("snoozed", occurrence.snoozed)
    }
  })
  put("ringing", ringing?.let { current -> JSObject().apply {
    put("alarmId", current.alarm.id)
    put("occurrenceId", current.occurrenceId)
    put("label", current.alarm.label)
    put("trigger", current.trigger)
    put("startedAtMs", current.startedAtMs)
    put("hour", current.alarm.hour)
    put("minute", current.alarm.minute)
    put("snoozeMins", current.alarm.snoozeMins)
    put("volume", current.alarm.volume.toDouble())
    put("canSnooze", current.trigger != "test" && current.alarm.snoozeMins > 0)
    put("autoSnoozesRemaining", (current.alarm.autoSnoozes - current.autoSnoozesUsed).coerceAtLeast(0))
    put("sourceKind", current.sourceKind)
    put("title", current.title)
    put("note", current.note)
  } })
  put("permissions", alarmPermissions(context))
  put("audio", AlarmAudioReadiness.snapshot(context))
  put("error", error)
}

private fun alarmPermissions(context: Context): JSObject = JSObject().apply {
  put("exact", when {
    Build.VERSION.SDK_INT < Build.VERSION_CODES.S -> "notRequired"
    AndroidAlarmScheduler.canScheduleExact(context) -> "granted"
    else -> "denied"
  })
  put("notifications", when {
    !context.getSystemService(NotificationManager::class.java).areNotificationsEnabled() -> "denied"
    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU -> "notRequired"
    ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
      PackageManager.PERMISSION_GRANTED -> "granted"
    else -> "denied"
  })
  val channelImportance = AlarmPlaybackService.alarmChannelImportance(context)
  put("alarmChannel", when {
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O -> "notRequired"
    channelImportance == null -> "notCreated"
    channelImportance == NotificationManager.IMPORTANCE_NONE -> "blocked"
    channelImportance < NotificationManager.IMPORTANCE_HIGH -> "quiet"
    else -> "high"
  })
  put("fullScreen", when {
    Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> "notRequired"
    context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent() -> "granted"
    else -> "denied"
  })
  put("dnd", AlarmDnd.snapshot(context))
  put("alarmScreenOverlay", alarmScreenOverlayAccess(context))
  val power = context.getSystemService(PowerManager::class.java)
  put("batteryOptimized", !power.isIgnoringBatteryOptimizations(context.packageName))
  put("manufacturer", Build.MANUFACTURER)
  put("brand", Build.BRAND)
}

internal fun alarmScreenOverlayAccess(context: Context): String = try {
  if (Settings.canDrawOverlays(context)) "granted" else "denied"
} catch (_: Exception) {
  "unknown"
}

internal fun alarmSettingsIntent(context: Context, setting: String): Intent {
  val appInfo = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
    Uri.parse("package:${context.packageName}"))
  return when (setting) {
    "exact" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
        Uri.parse("package:${context.packageName}"))
    } else appInfo
    "notifications" -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
    "battery" -> Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
      Uri.parse("package:${context.packageName}"))
    "fullscreen" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
        Uri.parse("package:${context.packageName}"))
    } else appInfo
    "dndSettings" -> Intent(Settings.ACTION_ZEN_MODE_PRIORITY_SETTINGS)
    "alarmScreen" -> Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
      Uri.parse("package:${context.packageName}"))
    "alarmChannel" -> Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      .putExtra(Settings.EXTRA_CHANNEL_ID, AlarmPlaybackService.CHANNEL_ID)
    "appInfo" -> appInfo
    else -> throw IllegalArgumentException("Unknown alarm setting")
  }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
}
