package com.aerowave.audio

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import androidx.activity.result.ActivityResult
import app.tauri.plugin.Invoke
import java.io.File
import java.io.OutputStream
import java.io.OutputStreamWriter
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.Executors
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

internal object BackupDocuments {
  const val MAX_BYTES = 2 * 1024 * 1024
  private val recoveryName = Regex("aerowave\\.before-restore-raw-[0-9]{8}-[0-9]{6}-[0-9]{1,2}\\.json")
  private val worker = Executors.newSingleThreadExecutor { task ->
    Thread(task, "aerowave-backup-documents").apply { isDaemon = true }
  }
  private val main by lazy { Handler(Looper.getMainLooper()) }

  fun openIntent(): Intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
    addCategory(Intent.CATEGORY_OPENABLE)
    type = "application/json"
    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
  }

  fun createIntent(
    name: String = "Aerowave-backup.json", mediaType: String = "application/json",
  ): Intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
    addCategory(Intent.CATEGORY_OPENABLE)
    type = mediaType
    putExtra(Intent.EXTRA_TITLE, name)
    addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
  }

  fun readResult(context: Context, invoke: Invoke, result: ActivityResult) {
    val uri = selectedUri(invoke, result, Intent.FLAG_GRANT_READ_URI_PERMISSION) ?: return
    worker.execute {
      try {
        val content = context.contentResolver.openInputStream(uri)?.use(::readUtf8)
          ?: throw IllegalStateException("Android could not open the selected backup")
        main.post { invoke.resolveObject(content) }
      } catch (error: Exception) {
        main.post {
          invoke.reject(error.message ?: "Android could not read the selected backup", error)
        }
      }
    }
  }

  fun writeResult(context: Context, invoke: Invoke, result: ActivityResult, content: String) {
    writeSelection(context, invoke, result) { it.write(encodeUtf8(content)) }
  }

  fun writeRecoveryResult(context: Context, invoke: Invoke, result: ActivityResult, name: String) {
    writeSelection(context, invoke, result) { output ->
      val setup = recoverySource(context, name)
      val native = nativeRecoverySource(setup)
      if (native == null) {
        setup.inputStream().use { it.copyTo(output) }
      } else {
        ZipOutputStream(output).use { zip ->
          copyEntry(zip, "setup.json", setup)
          copyEntry(zip, "android-alarms-original.json", native)
        }
      }
    }
  }

  fun recoveryIntent(context: Context, name: String): Intent {
    val setup = recoverySource(context, name)
    return if (nativeRecoverySource(setup) == null) createIntent(setup.name)
    else createIntent(setup.nameWithoutExtension + ".zip", "application/zip")
  }

  fun preserveNativeRecovery(
    context: Context, name: String, raw: String, syncDirectory: (File) -> Unit = ::syncRecoveryDirectory,
  ) {
    val setup = recoverySource(context, name)
    val directory = checkNotNull(setup.parentFile)
    val archive = nativeRecoveryPath(setup)
    val staged = File.createTempFile(".aerowave-alarms-", ".tmp", directory)
    var published = false
    try {
      val encoder = StandardCharsets.UTF_8.newEncoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
      OutputStreamWriter(staged.outputStream(), encoder).use { writer ->
        var offset = 0
        while (offset < raw.length) {
          val count = minOf(8192, raw.length - offset)
          writer.write(raw, offset, count)
          offset += count
        }
      }
      RandomAccessFile(staged, "rw").use { it.fd.sync() }
      Files.createLink(archive.toPath(), staged.toPath())
      published = true
      syncDirectory(directory)
    } catch (error: Exception) {
      if (published) archive.delete()
      throw error
    } finally {
      staged.delete()
    }
  }

  private fun syncRecoveryDirectory(directory: File) {
    val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
    try { Os.fsync(fd) } finally { Os.close(fd) }
  }

  private fun recoverySource(context: Context, name: String): File =
    recoverySource(File(context.applicationInfo.dataDir), name)

  internal fun recoverySource(directory: File, name: String): File {
    require(recoveryName.matches(name)) { "Invalid recovery file name" }
    val file = File(directory.canonicalFile, name)
    require(file.canonicalFile == file && file.isFile) { "Recovery copy is unavailable" }
    return file
  }

  private fun nativeRecoveryPath(setup: File): File =
    File(setup.parentFile, setup.name + ".android-alarms-original")

  private fun nativeRecoverySource(setup: File): File? {
    val file = nativeRecoveryPath(setup)
    if (!file.exists()) return null
    require(file.canonicalFile == file && file.isFile) { "Native alarm recovery copy is unavailable" }
    return file
  }

  private fun copyEntry(zip: ZipOutputStream, name: String, source: File) {
    zip.putNextEntry(ZipEntry(name))
    source.inputStream().use { it.copyTo(zip) }
    zip.closeEntry()
  }

  private fun writeSelection(
    context: Context, invoke: Invoke, result: ActivityResult, write: (OutputStream) -> Unit,
  ) {
    val uri = selectedUri(invoke, result, Intent.FLAG_GRANT_WRITE_URI_PERMISSION) ?: return
    worker.execute {
      try {
        context.contentResolver.openOutputStream(uri, "wt")?.use(write)
          ?: throw IllegalStateException("Android could not write the selected backup")
        val name = runCatching { displayName(context, uri) }.getOrNull() ?: uri.toString()
        main.post { invoke.resolveObject(name) }
      } catch (error: Exception) {
        main.post {
          invoke.reject(error.message ?: "Android could not save the backup", error)
        }
      }
    }
  }

  private fun selectedUri(invoke: Invoke, result: ActivityResult, grant: Int): Uri? {
    if (result.resultCode == Activity.RESULT_CANCELED) {
      invoke.resolve()
      return null
    }
    if (result.resultCode != Activity.RESULT_OK) {
      invoke.reject("Android could not open the document picker")
      return null
    }
    val data = result.data
    val uri = data?.data
    if (uri == null || uri.scheme != "content" || data.flags and grant == 0) {
      invoke.reject("Android did not grant access to the selected document")
      return null
    }
    return uri
  }

  private fun displayName(context: Context, uri: Uri): String? =
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
      ?.use { cursor ->
        val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (column >= 0 && cursor.moveToFirst()) cursor.getString(column)?.takeIf(String::isNotBlank)
        else null
      }

  internal fun readUtf8(input: java.io.InputStream): String {
    val buffer = ByteArray(MAX_BYTES + 1)
    var count = 0
    while (count < buffer.size) {
      val read = input.read(buffer, count, buffer.size - count)
      if (read < 0) break
      if (read == 0) continue
      count += read
    }
    require(count <= MAX_BYTES) { "Backup exceeds the 2 MiB limit" }
    val decoder = StandardCharsets.UTF_8.newDecoder()
      .onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT)
    return decoder.decode(ByteBuffer.wrap(buffer, 0, count)).toString()
  }

  internal fun encodeUtf8(content: String): ByteArray {
    require(content.length <= MAX_BYTES) { "Backup exceeds the 2 MiB limit" }
    val encoder = StandardCharsets.UTF_8.newEncoder()
      .onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT)
    val encoded = encoder.encode(CharBuffer.wrap(content))
    require(encoded.remaining() <= MAX_BYTES) { "Backup exceeds the 2 MiB limit" }
    return ByteArray(encoded.remaining()).also { encoded.get(it) }
  }
}
