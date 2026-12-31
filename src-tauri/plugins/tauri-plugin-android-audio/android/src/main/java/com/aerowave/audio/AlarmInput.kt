package com.aerowave.audio

/** A test ring stops on a volume press without creating a real snooze. */
fun alarmVolumeButtonSnoozes(trigger: String): Boolean = trigger != "test"

/** A release belongs to the same press and ring that received its first DOWN. */
class AlarmInputGate {
  private var occurrenceId: String? = null
  private var pressedKey: Int? = null
  private var actionStarted = false

  fun bind(occurrence: String?) {
    if (occurrenceId == occurrence) return
    occurrenceId = occurrence
    pressedKey = null
    actionStarted = false
  }

  fun volumeDown(keyCode: Int, repeatCount: Int, activeOccurrence: String): Boolean {
    if (occurrenceId != activeOccurrence || actionStarted) return false
    if (repeatCount == 0) pressedKey = keyCode
    return true
  }

  fun volumeUp(keyCode: Int, activeOccurrence: String): Boolean {
    val matches = occurrenceId == activeOccurrence && !actionStarted && pressedKey == keyCode
    pressedKey = null
    return matches
  }

  fun beginAction(activeOccurrence: String): Boolean {
    if (occurrenceId != activeOccurrence || actionStarted) return false
    actionStarted = true
    pressedKey = null
    return true
  }

  fun actionFailed(activeOccurrence: String) {
    if (occurrenceId == activeOccurrence) actionStarted = false
  }
}
