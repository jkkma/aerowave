package com.aerowave.audio

import android.app.Notification
import android.app.NotificationManager
import android.media.AudioManager
import android.os.Looper
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.common.TrackGroup
import androidx.media3.common.Tracks
import androidx.media3.exoplayer.ExoPlayer
import java.lang.reflect.Proxy
import java.time.Duration
import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.LooperMode
import org.robolectric.shadows.ShadowAlarmManager
import org.robolectric.shadows.ShadowNotificationManager
import org.robolectric.shadows.ShadowSystem

@RunWith(RobolectricTestRunner::class)
@Config(
  sdk = [33],
  shadows = [AlarmPreparedFocusTest.NotificationRecorder::class],
  instrumentedPackages = ["com.aerowave.audio"],
)
@LooperMode(LooperMode.Mode.PAUSED)
class AlarmPreparedFocusTest {
  @Implements(NotificationManager::class)
  class NotificationRecorder : ShadowNotificationManager() {
    @Implementation
    override fun notify(tag: String?, id: Int, notification: Notification) {
      if (id == AlarmPlaybackService.NOTIFICATION_ID) {
        if (ringing.isEmpty()) firstRing = AlarmStateStore.snapshot(RuntimeEnvironment.getApplication()).ringing
        ringing += notification
      }
      super.notify(tag, id, notification)
    }

    companion object {
      val ringing = mutableListOf<Notification>()
      internal var firstRing: RingingRecord? = null
        private set
    }
  }

  private class AdvancingDecoder(service: AlarmPlaybackService) {
    var playing = false
      private set
    var prepared = 0
      private set

    init {
      val field = AlarmPlaybackService::class.java.getDeclaredField("player").apply { isAccessible = true }
      val original = field.get(service) as ExoPlayer
      val audio = TrackGroup("audio", Format.Builder().setSampleMimeType(MimeTypes.AUDIO_AAC).build())
      val tracks = Tracks(listOf(Tracks.Group(audio, false, intArrayOf(C.FORMAT_HANDLED), booleanArrayOf(true))))
      val player = Proxy.newProxyInstance(ExoPlayer::class.java.classLoader, arrayOf(ExoPlayer::class.java)) { _, method, args ->
        when (method.name) {
          "prepare" -> { prepared++; null }
          "setMediaItem" -> null
          "play" -> { playing = true; null }
          "pause", "stop" -> { playing = false; null }
          "isPlaying", "getPlayWhenReady" -> playing
          "getCurrentPosition", "getBufferedPosition" -> SystemClock.elapsedRealtime()
          "getCurrentTracks" -> tracks
          "getPlaybackState" -> Player.STATE_READY
          else -> method.invoke(original, *args.orEmpty())
        }
      }
      field.set(service, player)
    }
  }

  private val uri = "https://example.org/prepared.aac"
  private val station = NativeStation("station", "Prepared station", "https://example.org/radio")
  private val occurrence = "station:due"
  private val alarm = NativeAlarm("wake", "Wake", 7, 0, emptyList(), true,
    NativeAlarmSource.Station(station.id), 0.5f, 0, 10, 0, 0)

  private fun idle(ms: Long = 0) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

  private fun withRingingStation(focusResponse: Int, check: (AdvancingDecoder, AudioManager) -> Unit) {
    val context = RuntimeEnvironment.getApplication()
    // The readiness check uses the application's wall clock, while the fake
    // decoder and paused looper advance Android's elapsed time.
    val now = ShadowSystem.currentTimeMillis()
    val due = now + 30_000L
    val scheduled = ScheduledOccurrence(alarm.id, occurrence, due, false)
    ShadowAlarmManager.setCanScheduleExactAlarms(true)
    AlarmStateStore.update(context) {
      PersistedAlarmState(alarms = listOf(alarm), stations = listOf(station), scheduled = mapOf(alarm.id to scheduled))
    }
    val candidate = checkNotNull(AlarmPreparation.next(AlarmStateStore.snapshot(context), now))
    NotificationRecorder.ringing.clear()
    val controller = Robolectric.buildService(AlarmPlaybackService::class.java).create()
    val service = controller.get()
    val manager = service.getSystemService(AudioManager::class.java)
    try {
      val decoder = AdvancingDecoder(service)
      service.sourceExecutor = Executor { it.run() }
      service.stationStreamResolver = { _, _ -> ResolvedAlarmStream(uri, false) }
      service.onStartCommand(AlarmPlaybackService.prepareIntentFor(context, alarm.id, occurrence, due, false), 0, 1)
      idle(30_000)
      assertTrue(decoder.playing)
      assertEquals(1, decoder.prepared)

      val claimed = RingingRecord(alarm, occurrence, "scheduled", due, SystemClock.elapsedRealtime())
      AlarmStateStore.update(context) { it.copy(ringing = claimed, scheduled = emptyMap()) }
      assertTrue("The due-time claim must match the station prepared by the service",
        AlarmPreparation.matchesClaim(context, candidate, claimed))
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      shadowOf(manager).setNextFocusRequestResponse(focusResponse)
      service.onStartCommand(AlarmPlaybackService.intentFor(context, AlarmPlaybackService.ACTION_RING, occurrence), 0, 2)
      idle()

      val adopted = AlarmStateStore.snapshot(context).ringing!!
      assertEquals("station", adopted.sourceKind)
      assertEquals(station.name, adopted.title)
      assertEquals(uri, adopted.sourceUri)
      assertEquals(1, decoder.prepared)
      val initial = NotificationRecorder.ringing.first()
      assertEquals(station.name, initial.extras.getCharSequence(Notification.EXTRA_TEXT))
      assertEquals(uri, NotificationRecorder.firstRing?.sourceUri)
      assertEquals(station.name, NotificationRecorder.firstRing?.title)
      assertNotNull(initial.fullScreenIntent)
      assertFalse(initial.actions.any { it.title.toString() == "Resume sound" })
      check(decoder, manager)
      assertEquals(1, NotificationRecorder.ringing.count { it.fullScreenIntent != null })
      assertEquals(1, decoder.prepared)
    } finally {
      manager.mode = AudioManager.MODE_NORMAL
      controller.destroy()
      NotificationRecorder.ringing.clear()
    }
  }

  private fun note() = AlarmStateStore.snapshot(RuntimeEnvironment.getApplication()).ringing!!.note

  @Test fun deniedFocusPublishesAWorkingResumeActionWithoutReopeningTheAlarmScreen() {
    withRingingStation(AudioManager.AUDIOFOCUS_REQUEST_FAILED) { decoder, manager ->
      val updates = NotificationRecorder.ringing
      assertFalse(decoder.playing)
      assertTrue(note()!!.contains("Android denied alarm sound"))
      assertEquals(2, updates.size)
      assertNull(updates.last().fullScreenIntent)
      val resume = updates.last().actions.single { it.title.toString() == "Resume sound" }
      idle(2_000)
      assertFalse(decoder.playing)

      shadowOf(manager).setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
      val action = shadowOf(resume.actionIntent).savedIntent
      assertEquals(AlarmActionReceiver::class.java.name, action.component?.className)
      AlarmActionReceiver().onReceive(RuntimeEnvironment.getApplication(), action)
      idle()

      assertTrue(decoder.playing)
      assertNull(note())
      assertFalse(updates.last().actions.any { it.title.toString() == "Resume sound" })
    }
  }

  @Test fun delayedFocusWaitsForGainWithoutAManualRecoveryAction() {
    withRingingStation(AudioManager.AUDIOFOCUS_REQUEST_DELAYED) { decoder, manager ->
      assertFalse(decoder.playing)
      assertEquals("Waiting for Android audio focus", note())
      assertFalse(NotificationRecorder.ringing.last().actions.any { it.title.toString() == "Resume sound" })
      shadowOf(manager).lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      idle()
      assertTrue(decoder.playing)
      assertNull(note())
    }
  }

  @Test fun grantedFocusKeepsTheWarmDecoderAndLaterFocusLossCanBeRetried() {
    withRingingStation(AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { decoder, manager ->
      assertTrue(decoder.playing)
      assertNull(note())
      assertEquals(1, NotificationRecorder.ringing.size)
      shadowOf(manager).lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
      idle()
      assertFalse(decoder.playing)
      assertTrue(note()!!.contains("interrupted"))
      assertTrue(NotificationRecorder.ringing.last().actions.any { it.title.toString() == "Resume sound" })
    }
  }
}
