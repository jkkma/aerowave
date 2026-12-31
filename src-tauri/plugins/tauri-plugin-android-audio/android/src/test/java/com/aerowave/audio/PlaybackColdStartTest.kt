package com.aerowave.audio

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.os.Looper
import android.webkit.WebView
import androidx.media3.exoplayer.ExoPlayer
import app.tauri.plugin.Invoke
import app.tauri.plugin.PluginHandle
import app.tauri.plugin.PluginManager
import com.fasterxml.jackson.databind.ObjectMapper
import java.time.Duration
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
@LooperMode(LooperMode.Mode.PAUSED)
class PlaybackColdStartTest {
  class QueuingActivity : Activity() {
    val starts = ArrayDeque<Intent>()

    override fun startForegroundService(service: Intent): ComponentName {
      starts.add(Intent(service))
      return requireNotNull(service.component)
    }
  }

  private val url = "https://radio.test/live"
  private val args = JSONObject().put("url", url).put("sourceUrl", url).put("title", "Radio").put("generation", 8)

  private fun plugin(activity: Activity): PluginHandle {
    shadowOf(activity.application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    return PluginHandle(PluginManager, "android-audio", AndroidAudioPlugin(activity), "{}", ObjectMapper())
  }

  private fun call(plugin: PluginHandle, command: String, args: JSONObject): JSONObject {
    var callback: Long? = null
    var response: String? = null
    val invoke = Invoke(1, command, 2, 3, { id, data ->
      callback = id
      response = data
    }, args.toString(), ObjectMapper())
    plugin.invoke(invoke)
    shadowOf(Looper.getMainLooper()).idle()
    assertEquals(response, 2L, callback)
    return JSONObject(response!!)
  }

  private fun play(plugin: PluginHandle, activity: QueuingActivity): Intent {
    assertEquals(STATUS_BUFFERING, call(plugin, "play", args).getString("status"))
    return activity.starts.removeFirst()
  }

  private fun stop(plugin: PluginHandle) {
    assertEquals(STATUS_IDLE, call(plugin, "stop", JSONObject()).getString("status"))
  }

  private fun player(service: PlaybackService): ExoPlayer = PlaybackService::class.java
    .getDeclaredField("player").apply { isAccessible = true }.get(service) as ExoPlayer

  @Test fun delayedColdPlayCannotPrepareAfterTheBridgeAcknowledgesStop() {
    val activity = Robolectric.buildActivity(QueuingActivity::class.java).setup()
    try {
      val plugin = plugin(activity.get())
      val canceled = play(plugin, activity.get())
      stop(plugin)

      val controller = Robolectric.buildService(PlaybackService::class.java).create()
      val service = controller.get()
      val replacement: Intent
      try {
        service.onStartCommand(canceled, 0, 1)
        assertNull(player(service).currentMediaItem)
        assertFalse(player(service).playWhenReady)
        assertEquals(STATUS_IDLE, AudioStateStore.snapshot(service).status)
        assertEquals("", AudioStateStore.snapshot(service).playableUrl)
        assertTrue(shadowOf(service).isStoppedBySelf)
        replacement = play(plugin, activity.get())
      } finally { controller.destroy() }

      val restarted = Robolectric.buildService(PlaybackService::class.java).create()
      try {
        assertEquals(STATUS_BUFFERING, AudioStateStore.snapshot(restarted.get()).status)
        restarted.get().onStartCommand(replacement, 0, 2)
        assertNull(AudioStateStore.snapshot(restarted.get()).stationId)
        assertEquals(url, player(restarted.get()).currentMediaItem?.localConfiguration?.uri.toString())
        assertTrue(player(restarted.get()).playWhenReady)
      } finally { restarted.destroy() }
    } finally { activity.pause().stop().destroy() }
  }

  @Test fun delayedColdPlayCannotConsumeAnIdenticalNewerRequestOrStopItsService() {
    val activity = Robolectric.buildActivity(QueuingActivity::class.java).setup()
    try {
      val plugin = plugin(activity.get())
      args.put("stationId", "saved-station")
      val canceled = play(plugin, activity.get())
      stop(plugin)
      val replacement = play(plugin, activity.get())

      val controller = Robolectric.buildService(PlaybackService::class.java).create()
      val service = controller.get()
      try {
        service.onStartCommand(canceled, 0, 1)
        assertNull(player(service).currentMediaItem)
        assertFalse(shadowOf(service).isStoppedBySelf)
        assertEquals(STATUS_BUFFERING, AudioStateStore.snapshot(service).status)

        service.onStartCommand(replacement, 0, 2)
        assertEquals("saved-station", AudioStateStore.snapshot(service).stationId)
        assertEquals(url, player(service).currentMediaItem?.localConfiguration?.uri.toString())
        assertTrue(player(service).playWhenReady)
        service.onStartCommand(canceled, 0, 3)
        assertEquals(url, player(service).currentMediaItem?.localConfiguration?.uri.toString())
        assertTrue(player(service).playWhenReady)
        assertFalse(shadowOf(service).isStoppedBySelf)
      } finally { controller.destroy() }
    } finally { activity.pause().stop().destroy() }
  }

  @Test fun webViewReloadReadsActiveAndExpiredSleepTimersFromFullPlaybackState() {
    val activity = Robolectric.buildActivity(QueuingActivity::class.java).setup()
    try {
      val host = activity.get()
      val initial = plugin(host)
      args.put("url", "content://fixture/track").put("sourceFolder", "content://fixture/music")
      val queued = play(initial, host)
      val controller = Robolectric.buildService(PlaybackService::class.java).create()
      try {
        val service = controller.get()
        // The clock and bridge run without waiting for a document provider.
        player(service).removeListener(service)
        service.onStartCommand(queued, 0, 1)
        assertEquals(STATUS_PAUSED, call(initial, "pause", JSONObject()).getString("status"))
        val armed = call(initial, "setSleepTimer", JSONObject().put("minutes", 1))
        val revision = armed.getLong("revision")

        fun playbackAfterReload(): JSONObject {
          val webView = WebView(host)
          val reloaded = plugin(host)
          return try {
            reloaded.load(webView)
            call(reloaded, "getState", JSONObject())
          } finally { webView.destroy() }
        }

        val running = playbackAfterReload()
        assertEquals(STATUS_PAUSED, running.getString("status"))
        assertEquals(8L, running.getLong("generation"))
        val active = running.getJSONObject("sleepTimer")
        assertEquals(revision, active.getLong("revision"))
        val timer = active.getJSONObject("timer")
        assertEquals(armed.getJSONObject("timer").getLong("endsAtMs"), timer.getLong("endsAtMs"))
        assertTrue(timer.getLong("remainingMs") in 1L..60_000L)

        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMinutes(1))
        val expired = playbackAfterReload()
        assertEquals(STATUS_IDLE, expired.getString("status"))
        val finished = expired.getJSONObject("sleepTimer")
        assertEquals(revision + 1, finished.getLong("revision"))
        assertEquals(SLEEP_OUTCOME_FINISHED, finished.getString("outcome"))
        assertTrue(finished.isNull("timer"))
      } finally { controller.destroy() }
    } finally { activity.pause().stop().destroy() }
  }
}
