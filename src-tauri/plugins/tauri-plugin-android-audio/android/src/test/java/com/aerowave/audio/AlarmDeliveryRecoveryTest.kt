package com.aerowave.audio

import android.app.AlarmManager
import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.SharedPreferences
import android.os.SystemClock
import android.provider.Settings
import java.time.Instant
import java.time.ZoneId
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlarmManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AlarmDeliveryRecoveryTest {
  private val context: Context get() = RuntimeEnvironment.getApplication()
  private val manager get() = context.getSystemService(AlarmManager::class.java)
  private fun clocks() = Shadows.shadowOf(manager).scheduledAlarms.filter { it.alarmClockInfo != null }

  @Before fun prepare() {
    AlarmPlaybackService.clearPending()
    ShadowAlarmManager.setCanScheduleExactAlarms(true)
    Settings.Global.putInt(context.contentResolver, Settings.Global.BOOT_COUNT, 3)
  }

  @After fun clearPending() { AlarmPlaybackService.clearPending() }

  private fun alarm(at: Long): NativeAlarm {
    val time = Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault())
    return NativeAlarm("wake", "Wake", time.hour, time.minute, emptyList(), true,
      NativeAlarmSource.Folder("content://new"), 0.8f, 0, 10, 0, 1)
  }

  private fun arm(definition: NativeAlarm) = AndroidAlarmScheduler.rebuild(context, "sync") {
    AlarmStateTransitions.syncSchedules(it, listOf(definition)).copy(initialized = true)
  }

  private fun assertClocksMatch(state: PersistedAlarmState) {
    val pending = state.scheduled.values + state.snoozes.values
    assertEquals(pending.size, clocks().size)
    val installed = mutableSetOf<String>()
    for (clock in clocks()) {
      val intent = Shadows.shadowOf(clock.operation).savedIntent
      val expected = pending.single { it.occurrenceId == AndroidAlarmScheduler.readOccurrenceId(intent) }
      assertTrue(installed.add(expected.occurrenceId))
      assertEquals(expected.alarmId, AndroidAlarmScheduler.readAlarmId(intent))
      assertEquals(expected.atMs, AndroidAlarmScheduler.readExpectedAt(intent))
      assertEquals(expected.snoozed, AndroidAlarmScheduler.readSnoozed(intent))
      assertEquals(expected.atMs, clock.alarmClockInfo!!.triggerTime)
    }
  }

  @Test fun aQueuedFireBeforeTimeSetRearmsTheOneShotAndAcceptsItOnlyWhenDue() {
    val original = arm(alarm(System.currentTimeMillis() + 120_000L))
    val due = original.scheduled.getValue("wake")
    val operation = checkNotNull(clocks().single().operation) { "The one-shot must have a FIRE PendingIntent" }
    val queued = Intent(Shadows.shadowOf(operation).savedIntent)
    manager.cancel(operation) // Android dispatched FIRE before the clock moved back.
    AlarmReceiver().onReceive(context, queued)
    assertEquals(original, AlarmStateStore.snapshot(context))
    assertClocksMatch(original)
    val rebuilt = AndroidAlarmScheduler.rebuild(context, Intent.ACTION_TIME_CHANGED)
    assertEquals(due, rebuilt.scheduled.getValue("wake"))
    assertTrue(rebuilt.alarms.single().enabled)
    assertClocksMatch(rebuilt)
    fun claim() = AndroidAlarmScheduler.claim(context, due.alarmId, due.occurrenceId, due.atMs, false, due.atMs)
    assertEquals(due.occurrenceId, claim()?.occurrenceId)
    assertNull(claim())
    assertFalse(AlarmStateStore.snapshot(context).alarms.single().enabled)
  }

  @Test fun rejectedStartCanBeClaimedBeforeExpiryButCannotSpinAtTheBoundary() {
    val now = System.currentTimeMillis()
    val at = now - AlarmSchedule.MISSED_WINDOW_MS + 40_000L
    val definition = alarm(at)
    val due = ScheduledOccurrence(definition.id, "due", at, false)
    AlarmStateStore.update(context) { PersistedAlarmState(initialized = true, alarms = listOf(definition),
      scheduled = mapOf(definition.id to due)) }
    val refused = object : ContextWrapper(context) {
      override fun startForegroundService(service: Intent): ComponentName =
        throw IllegalStateException("Rejected start")
    }
    val fire = Intent(context, AlarmReceiver::class.java).setAction(AndroidAlarmScheduler.ACTION_FIRE)
      .putExtra("alarmId", due.alarmId).putExtra("occurrenceId", due.occurrenceId)
      .putExtra("expectedAt", due.atMs).putExtra("snoozed", false)
    assertThrows(IllegalStateException::class.java) { AlarmReceiver().onReceive(refused, fire) }
    val state = AlarmStateStore.snapshot(context)
    val retry = state.snoozes.getValue(definition.id)
    assertClocksMatch(state)
    assertTrue(retry.atMs > now)
    assertTrue(retry.atMs < retry.expiresAtMs!!)
    val projected = AlarmStateTransitions.reprojectSnooze(retry, now - 3_600_000L, retry.elapsedDeadlineMs!!, 3)
    assertFalse(AlarmStateTransitions.isExpired(projected, projected.atMs))
    assertTrue(projected.atMs < projected.expiresAtMs!!)
    Settings.Global.putInt(context.contentResolver, Settings.Global.BOOT_COUNT, 4)
    val claimed = AndroidAlarmScheduler.claim(context, retry.alarmId, retry.occurrenceId,
      retry.atMs, true, retry.atMs)!!
    assertEquals(retry.expiresAtMs, claimed.deliveryExpiresAtMs)
    AndroidAlarmScheduler.failedStart(context, claimed.occurrenceId)
    val retired = AlarmStateStore.snapshot(context)
    assertNull(retired.ringing)
    assertTrue(retired.snoozes.isEmpty())
    assertFalse(retired.error.orEmpty().contains("will be retried"))
  }

  private fun overlappingClaim(): Pair<ScheduledOccurrence, RingingRecord> {
    val now = System.currentTimeMillis()
    val at = now / 60_000L * 60_000L
    val definition = alarm(at)
    val previous = alarm(at - 300_000L).copy(enabled = false)
    val snooze = ScheduledOccurrence(definition.id, "earlier-snooze", now + 300_000L, true,
      heldUri = "content://old/track", heldKind = "folder", heldFolder = "content://old",
      elapsedDeadlineMs = SystemClock.elapsedRealtime() + 300_000L, bootCount = 3)
    val saved = AlarmStateTransitions.syncSchedules(PersistedAlarmState(initialized = true,
      alarms = listOf(previous), snoozes = mapOf(definition.id to snooze)), listOf(definition))
    val due = AlarmStateTransitions.nextScheduled(definition, null, at - 60_000L)!!
    AlarmStateStore.update(context) { saved.copy(scheduled = mapOf(definition.id to due)) }
    val ring = AndroidAlarmScheduler.claim(context, definition.id, due.occurrenceId, due.atMs, false)!!
    assertFalse(ring.alarm.enabled)
    assertEquals(snooze, AlarmStateStore.snapshot(context).snoozes[definition.id])
    return snooze to ring
  }

  @Test fun rejectedCalendarStartArmsBothClocksAcrossRebootAndDeletionCancelsBoth() {
    val (snooze, ring) = overlappingClaim()
    AndroidAlarmScheduler.failedStart(context, ring.occurrenceId)
    val recovered = AlarmStateStore.snapshot(context)
    assertEquals(snooze, recovered.snoozes[ring.alarm.id])
    val retry = recovered.snoozes.values.single { it.occurrenceId != snooze.occurrenceId }
    assertEquals(ring.deliveryExpiresElapsedMs, retry.expiresElapsedMs)
    assertNull(retry.heldUri)
    assertNotEquals(snooze.atMs, retry.atMs)
    assertClocksMatch(recovered)
    Settings.Global.putInt(context.contentResolver, Settings.Global.BOOT_COUNT, 4)
    val afterBoot = AndroidAlarmScheduler.rebuild(context, Intent.ACTION_BOOT_COMPLETED)
    assertEquals(recovered.snoozes.keys, afterBoot.snoozes.keys)
    assertFalse(afterBoot.alarms.single().enabled)
    assertClocksMatch(afterBoot)
    val removed = AndroidAlarmScheduler.rebuild(context, "sync") {
      AlarmStateTransitions.syncSchedules(it, emptyList())
    }
    assertTrue(removed.snoozes.isEmpty())
    assertClocksMatch(removed)
  }

  @Test fun lostCalendarClaimKeepsItsOwnSourceAndExpiryAndCannotConsumeTheOlderSnooze() {
    val (snooze, ring) = overlappingClaim()
    AlarmStateStore.update(context) { it.copy(ringing = ring.copy(
      sourceUri = "content://new/track", sourceFolder = "content://new", sourceKind = "folder")) }
    AlarmPlaybackService.clearPending()
    val recovered = AndroidAlarmScheduler.reconcileOnStartup(context)
    val retry = recovered.snoozes.values.single { it.occurrenceId != snooze.occurrenceId }
    assertEquals("content://new/track", retry.heldUri)
    assertEquals(ring.deliveryExpiresElapsedMs, retry.expiresElapsedMs)
    assertClocksMatch(recovered)
    val claimed = AndroidAlarmScheduler.claim(context, retry.alarmId, retry.occurrenceId, retry.atMs, true)!!
    assertEquals(retry.heldUri, claimed.sourceUri)
    assertEquals(ring.deliveryExpiresElapsedMs, claimed.deliveryExpiresElapsedMs)
    val after = AlarmStateStore.snapshot(context)
    assertFalse(after.alarms.single().enabled)
    assertEquals(snooze.occurrenceId, after.snoozes.values.single().occurrenceId)
    assertEquals(snooze.heldUri, after.snoozes.values.single().heldUri)
    assertNull(AndroidAlarmScheduler.claim(context, retry.alarmId, retry.occurrenceId, retry.atMs, true))
  }

  @Test fun claimingTheOlderSnoozeFirstDefersTheIndependentRetryWithoutExtendingIt() {
    val (snooze, ring) = overlappingClaim()
    AndroidAlarmScheduler.failedStart(context, ring.occurrenceId)
    val retry = AlarmStateStore.snapshot(context).snoozes.values.single { it.occurrenceId != snooze.occurrenceId }
    Settings.Global.putInt(context.contentResolver, Settings.Global.BOOT_COUNT, 4)
    val first = AndroidAlarmScheduler.claim(context, snooze.alarmId, snooze.occurrenceId,
      snooze.atMs, true, snooze.atMs)!!
    assertEquals(snooze.heldUri, first.sourceUri)
    assertNull(AndroidAlarmScheduler.claim(context, retry.alarmId, retry.occurrenceId,
      retry.atMs, true, snooze.atMs))
    val deferred = AlarmStateStore.snapshot(context).snoozes.values.single()
    assertTrue(deferred.atMs > snooze.atMs)
    assertEquals(retry.expiresAtMs, deferred.expiresAtMs)
    val again = AndroidAlarmScheduler.scheduleSnooze(context, first)
    assertTrue(deferred in again.snoozes.values)
    assertEquals(snooze.heldUri, again.snoozes.getValue(snooze.alarmId).heldUri)
    assertClocksMatch(again)
  }

  @Test fun dismissalAfterTheFirstRetryStillLeavesADeliverableFinalAttempt() {
    val (snooze, ring) = overlappingClaim()
    // Use the wall-clock fallback so each delivery can be sampled at its exact deadline.
    Settings.Global.putInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)
    val now = System.currentTimeMillis()
    val expires = now + 100_000L
    val older = snooze.copy(atMs = now + 59_000L, elapsedDeadlineMs = null, bootCount = null)
    AlarmStateStore.update(context) { it.copy(
      snoozes = mapOf(older.alarmId to older),
      ringing = ring.copy(deliveryExpiresAtMs = expires, deliveryExpiresElapsedMs = null, deliveryBootCount = null),
    ) }
    AndroidAlarmScheduler.failedStart(context, ring.occurrenceId)
    val retry = AlarmStateStore.snapshot(context).snoozes.values.single { it.occurrenceId != older.occurrenceId }
    assertTrue(retry.atMs >= now + 60_000L)
    val active = AndroidAlarmScheduler.claim(context, older.alarmId, older.occurrenceId,
      older.atMs, true, older.atMs)!!
    assertNull(AndroidAlarmScheduler.claim(context, retry.alarmId, retry.occurrenceId,
      retry.atMs, true, retry.atMs))
    val waiting = AlarmStateStore.snapshot(context)
    val last = waiting.snoozes.values.single()
    assertEquals(expires - 5_000L, last.atMs)
    assertEquals(expires, last.expiresAtMs)
    assertTrue(clocks().any { it.alarmClockInfo!!.triggerTime == last.atMs })
    // If still busy at the final attempt, retire only that occurrence without another wake.
    val retired = AlarmStateTransitions.deferBehindActive(waiting, last, last.atMs)
    assertTrue(retired.snoozes.isEmpty())
    assertEquals(active, retired.ringing)

    AndroidAlarmScheduler.dismiss(context, active.occurrenceId)
    AlarmPlaybackService.clearPending(active.occurrenceId)
    fun deliver(at: Long) = AndroidAlarmScheduler.claim(context, last.alarmId, last.occurrenceId,
      last.atMs, true, at)
    assertNull(deliver(retry.atMs + 1_000L))
    val finalClaim = deliver(last.atMs)!!
    assertEquals(expires, finalClaim.deliveryExpiresAtMs)
    assertFalse(finalClaim.alarm.enabled)
  }

  @Test fun equalDeadlinesAndAnAlarmIdMatchingTheRecoveryKeyCannotMergeTwoClocks() {
    val now = System.currentTimeMillis()
    val definition = alarm(now).copy(enabled = false)
    val first = ScheduledOccurrence(definition.id, AlarmSchedule.occurrenceId(definition.id, now, true), now, true)
    val original = PersistedAlarmState(initialized = true, alarms = listOf(definition),
      snoozes = mapOf(definition.id to first),
      ringing = RingingRecord(definition, "new-calendar", "scheduled", now, 0))
    val second = AlarmStateTransitions.ringDuringRebuild(original, now, null).recoveredSnooze!!
    assertNotEquals(first.occurrenceId, second.occurrenceId)
    val foreign = definition.copy(id = second.occurrenceId)
    val withForeign = original.copy(alarms = listOf(definition, foreign))
    val both = withForeign.copy(snoozes = withForeign.addingSnooze(second), ringing = null)
    assertFalse(foreign.id in both.snoozes)
    AlarmStateStore.update(context) { both }
    val rebuilt = AndroidAlarmScheduler.rebuild(context)
    assertEquals(2, rebuilt.snoozes.size)
    assertClocksMatch(rebuilt)
    val duplicate = original.copy(ringing = original.ringing!!.copy(occurrenceId = first.occurrenceId))
    assertNull(AlarmStateTransitions.ringDuringRebuild(duplicate, now, null).recoveredSnooze)
  }

  @Test fun timeoutMaintenanceCannotReinstallAnOlderRevisionOverAnEditOrCancellation() {
    val now = System.currentTimeMillis()
    val earlier = alarm(now + 600_000L)
    val later = alarm(now + 4_200_000L)
    for (replacement in listOf(earlier, earlier.copy(enabled = false), later.copy(label = "Renamed"))) {
      arm(later)
      val test = RingingRecord(earlier, "test-handoff", "test", now, 0)
      val started = AlarmStateStore.update(context) { it.copy(revision = it.revision + 1, ringing = test) }
      AlarmPlaybackService.markPending(test.occurrenceId)
      val committed = CountDownLatch(1)
      val resume = CountDownLatch(1)
      val storage = context.createDeviceProtectedStorageContext()
      val timeout = object : ContextWrapper(context) {
        var reads = 0
        override fun createDeviceProtectedStorageContext(): Context = this
        override fun getSharedPreferences(name: String, mode: Int): SharedPreferences {
          // Pause between the timeout commit and acquiring the maintenance read lock.
          if (name == "aerowave_android_alarms" && ++reads == 2) {
            committed.countDown()
            assertTrue(resume.await(10, TimeUnit.SECONDS))
          }
          return storage.getSharedPreferences(name, mode)
        }
      }
      val task = FutureTask { AndroidAlarmScheduler.failedStart(timeout, test.occurrenceId) }
      Thread(task).start()
      val edited = try {
        assertTrue(committed.await(10, TimeUnit.SECONDS))
        val retired = AlarmStateStore.snapshot(context)
        assertNull(retired.ringing)
        assertEquals(started.revision + 1, retired.revision)
        arm(replacement)
      } finally { resume.countDown() }
      task.get(10, TimeUnit.SECONDS)
      assertEquals(started.revision + 2, edited.revision)
      assertEquals(edited, AlarmStateStore.snapshot(context))
      assertClocksMatch(edited)
    }
  }
}
