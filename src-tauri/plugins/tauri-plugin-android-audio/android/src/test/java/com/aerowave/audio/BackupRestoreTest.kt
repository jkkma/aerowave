package com.aerowave.audio

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.result.ActivityResult
import app.tauri.plugin.Invoke
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.charset.MalformedInputException
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

class BackupRestoreTest {
  @get:Rule val folder = TemporaryFolder()

  private fun alarm(enabled: Boolean = false, skipDate: String? = null) = NativeAlarm(
    id = "wake", label = "Wake", hour = 7, minute = 30, days = listOf(1),
    enabled = enabled, source = NativeAlarmSource.Station("station"), volume = 0.8f,
    fadeSecs = 20, snoozeMins = 10, autoStopMins = 30, autoSnoozes = 0,
    skipDate = skipDate,
  )

  @Test fun restoreReplacesOldScheduleAtRevision() {
    val old = PersistedAlarmState(
      initialized = true, revision = 9, alarms = listOf(alarm(enabled = true)),
      scheduled = mapOf("wake" to ScheduledOccurrence("wake", "old", 123L, false)),
    )
    val changed = AlarmStateTransitions.restore(
      old, listOf(alarm()), emptyList(), null, 9, null,
    )
    assertEquals(10L, changed.revision)
    assertEquals(false, changed.alarms.single().enabled)
    assertTrue(changed.scheduled.isEmpty())
    assertTrue(changed.snoozes.isEmpty())
  }

  @Test fun restoreRejectsActivityAndUnsafeImports() {
    val old = PersistedAlarmState(revision = 3)
    val cases = listOf(
      { AlarmStateTransitions.restore(old, listOf(alarm(enabled = true)), emptyList(), null, 3, null) },
      { AlarmStateTransitions.restore(old, listOf(alarm(skipDate = "2026-09-25")), emptyList(), null, 3, null) },
      { AlarmStateTransitions.restore(old, listOf(alarm()), emptyList(), null, 2, null) },
      { AlarmStateTransitions.restore(old, listOf(alarm()), emptyList(), null, 3, "pending") },
      { AlarmStateTransitions.restore(old.copy(snoozes = mapOf("wake" to
        ScheduledOccurrence("wake", "snooze", 123L, true))),
        listOf(alarm()), emptyList(), null, 3, null) },
    )
    cases.forEach { operation ->
      try {
        operation()
        fail("unsafe restore was accepted")
      } catch (_: IllegalArgumentException) {
        // Validation must happen before persistence.
      }
    }
  }

  @Test fun freshStateAndReadableTimerErrorAllowDisarmedRestore() {
    val states = listOf(PersistedAlarmState(), PersistedAlarmState(
      initialized = true, revision = 4, alarms = listOf(alarm(enabled = true)), error = "Timer error",
    ))
    states.forEach { old ->
      val changed = AlarmStateTransitions.restore(old, listOf(alarm()), emptyList(), null, old.revision, null)
      assertEquals(old.revision + 1, changed.revision)
      assertEquals(false, changed.alarms.single().enabled)
      assertEquals(null, changed.error)
    }
  }

  @Test fun rawRecoverySourceAllowsOnlyPrivateRecoveryNames() {
    val name = "aerowave.before-restore-raw-20261231-110000-0.json"
    val recovery = folder.newFile(name)
    recovery.writeBytes(ByteArray(BackupDocuments.MAX_BYTES + 1) { 65 })
    val resolved = BackupDocuments.recoverySource(folder.root, name)
    assertEquals(recovery.canonicalFile, resolved)
    assertEquals(BackupDocuments.MAX_BYTES + 1L, resolved.length())

    listOf("../$name", recovery.absolutePath, "aerowave.json", name.replace("raw-", "")).forEach { invalid ->
      val failure = runCatching { BackupDocuments.recoverySource(folder.root, invalid) }.exceptionOrNull()
      assertTrue(failure is IllegalArgumentException)
    }
  }

  @Test fun readUtf8BoundsAndRejectsMalformedText() {
    assertEquals("ñ", BackupDocuments.readUtf8(ByteArrayInputStream("ñ".toByteArray())))
    assertEquals(BackupDocuments.MAX_BYTES,
      BackupDocuments.readUtf8(ByteArrayInputStream(ByteArray(BackupDocuments.MAX_BYTES) { 65 })).length)
    try {
      BackupDocuments.readUtf8(ByteArrayInputStream(ByteArray(BackupDocuments.MAX_BYTES + 1)))
      fail("oversized backup was accepted")
    } catch (_: IllegalArgumentException) { }
    try {
      BackupDocuments.readUtf8(ByteArrayInputStream(byteArrayOf(0xc3.toByte(), 0x28)))
      fail("malformed UTF-8 was accepted")
    } catch (_: MalformedInputException) { }
    assertEquals("ñ", BackupDocuments.readUtf8(ByteArrayInputStream(BackupDocuments.encodeUtf8("ñ"))))
    try {
      BackupDocuments.encodeUtf8("\ud800")
      fail("malformed UTF-16 was accepted")
    } catch (_: MalformedInputException) { }
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class BackupRestoreStorageTest {
  @Test fun cancelledOrUngrantedRecoveryPickerKeepsThePrivateCopy() {
    val context: Context = RuntimeEnvironment.getApplication()
    val name = "aerowave.before-restore-raw-20261231-110000-0.json"
    val source = File(context.applicationInfo.dataDir, name)
    val original = "original recovery snapshot"
    source.writeText(original)

    fun result(selection: ActivityResult): Long? {
      var callback: Long? = null
      val invoke = Invoke(1, "saveRecoveryFile", 2, 3, { id, _ -> callback = id }, "{}", ObjectMapper())
      BackupDocuments.writeRecoveryResult(context, invoke, selection, name)
      return callback
    }

    assertEquals(2L, result(ActivityResult(Activity.RESULT_CANCELED, null)))
    val withoutWriteGrant = Intent().setData(Uri.parse("content://test/recovery"))
    assertEquals(3L, result(ActivityResult(Activity.RESULT_OK, withoutWriteGrant)))
    assertEquals(original, source.readText())
  }

  @Test fun unreadableNativeArchivePreservesBytesAndDoesNotClobberAnEarlierCopy() {
    val context: Context = RuntimeEnvironment.getApplication()
    val name = "aerowave.before-restore-raw-20261231-111000-0.json"
    val directory = File(context.applicationInfo.dataDir)
    File(directory, name).writeText("settings recovery document")
    val original = "{before:\r\n" + "a".repeat(8181) + "\uD83D\uDE00 ñ}"
    val archive = File(directory, "$name.android-alarms-original")

    var directorySyncs = 0
    // Robolectric's Windows host cannot open a directory descriptor. The
    // production default calls Android fsync, after the archive is published.
    BackupDocuments.preserveNativeRecovery(context, name, original) { synced ->
      assertEquals(directory.canonicalFile, synced)
      assertTrue(archive.isFile)
      directorySyncs++
    }
    assertEquals(1, directorySyncs)
    assertTrue(archive.readBytes().contentEquals(original.toByteArray(Charsets.UTF_8)))
    assertEquals("application/zip", BackupDocuments.recoveryIntent(context, name).type)
    assertTrue(runCatching {
      BackupDocuments.preserveNativeRecovery(context, name, "another") { directorySyncs++ }
    }.isFailure)
    assertEquals(1, directorySyncs)
    assertEquals(original, archive.readText())

    val failedName = "aerowave.before-restore-raw-20261231-111000-1.json"
    File(directory, failedName).writeText("another settings recovery document")
    val error = runCatching {
      BackupDocuments.preserveNativeRecovery(context, failedName, original) { error("sync failed") }
    }.exceptionOrNull()
    assertEquals("sync failed", error?.message)
    assertTrue(!File(directory, "$failedName.android-alarms-original").exists())
  }

  @Test fun restoreWithMatchingDefaultRevisionKeepsUnreadablePreference() {
    val context: Context = RuntimeEnvironment.getApplication()
    val preferences = context.createDeviceProtectedStorageContext()
      .getSharedPreferences("aerowave_android_alarms", Context.MODE_PRIVATE)
    val alarm = NativeAlarm(
      id = "wake", label = "Wake", hour = 7, minute = 30, days = listOf(1),
      enabled = false, source = NativeAlarmSource.Station("station"), volume = 0.8f,
      fadeSecs = 20, snoozeMins = 10, autoStopMins = 30, autoSnoozes = 0,
    )
    val original = JSONObject().put("initialized", true).put("revision", 8)
      .put("alarms", JSONArray().put(alarm.toJson()).put(alarm.toJson().put("minute", 99))).toString()
    assertTrue(preferences.edit().putString("state", original).commit())
    val readFailure = AlarmStateStore.snapshot(context)
    assertEquals(0L, readFailure.revision)
    assertTrue(readFailure.storageUnreadable)
    assertTrue(readFailure.error.orEmpty().contains("could not be read"))

    val failure = runCatching {
      AlarmStateStore.update(context) { old ->
        AlarmStateTransitions.restore(old, listOf(alarm), emptyList(), null, 0, null)
      }
    }.exceptionOrNull()
    assertTrue(failure is IllegalArgumentException)
    assertEquals(original, preferences.getString("state", null))

    val diskFailure = runCatching {
      AlarmStateStore.updateBeforeCommit(context, preserveUnreadable = { error("disk full") }) { old ->
        AlarmStateTransitions.restore(old, listOf(alarm), emptyList(), null, 0, null, archivingUnreadableState = true)
      }
    }.exceptionOrNull()
    assertEquals("disk full", diskFailure?.message)
    assertEquals(original, preferences.getString("state", null))

    var archived: String? = null
    val restored = AlarmStateStore.updateBeforeCommit(context, preserveUnreadable = { raw ->
      assertEquals(original, preferences.getString("state", null))
      archived = raw
    }) { old ->
      AlarmStateTransitions.restore(old, listOf(alarm), emptyList(), null, 0, null, archivingUnreadableState = true)
    }
    assertEquals(original, archived)
    assertEquals(1L, restored.revision)
    assertEquals(false, restored.alarms.single().enabled)
    assertEquals(false, AlarmStateStore.snapshot(context).storageUnreadable)
  }

  @Test fun wrongTypeAlarmDataIsUnreadableButMissingLegacyDataIsReadable() {
    val context: Context = RuntimeEnvironment.getApplication()
    val preferences = context.createDeviceProtectedStorageContext()
      .getSharedPreferences("aerowave_android_alarms", Context.MODE_PRIVATE)
    val invalid = """{"initialized":true,"revision":5,"alarms":{"wake":{"hour":7}}}"""
    assertTrue(preferences.edit().putString("state", invalid).commit())
    assertTrue(AlarmStateStore.snapshot(context).storageUnreadable)
    assertEquals(invalid, preferences.getString("state", null))

    val legacy = """{"initialized":true,"revision":5,"error":"timer warning"}"""
    assertTrue(preferences.edit().putString("state", legacy).commit())
    val readable = AlarmStateStore.snapshot(context)
    assertEquals(false, readable.storageUnreadable)
    assertEquals("timer warning", readable.error)
    assertTrue(readable.alarms.isEmpty())

    assertTrue(preferences.edit().putInt("state", 42).commit())
    assertTrue(runCatching { AlarmStateStore.snapshot(context) }.isFailure)
    assertEquals(42, preferences.getInt("state", 0))
  }
}
