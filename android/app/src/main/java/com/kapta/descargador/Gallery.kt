// Copia las descargas a la galería (MediaStore): Películas/Kapta Descargador o Música/Kapta Descargador.
// En Android 10+ no hace falta ningún permiso para guardar ahí archivos propios.
package com.kapta.descargador

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import com.kapta.descargador.core.UserError
import java.io.File

object Gallery {
    const val FOLDER = "Kapta Descargador"

    data class Saved(val uri: Uri, val path: String, val size: Long)

    private fun mimeOf(file: File, audio: Boolean): String {
        val ext = file.extension.lowercase()
        return when (ext) {
            "m4a" -> "audio/mp4"
            "wav" -> "audio/wav"
            "mkv" -> "video/x-matroska"
            else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: if (audio) "audio/mpeg" else "video/mp4"
        }
    }

    private fun collection(audio: Boolean): Uri =
        if (audio) MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        else MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)

    private fun relative(audio: Boolean) = (if (audio) Environment.DIRECTORY_MUSIC else Environment.DIRECTORY_MOVIES) + "/" + FOLDER

    @Suppress("DEPRECATION")
    private fun folder(audio: Boolean) = Environment.getExternalStorageDirectory().absolutePath + "/" + relative(audio)

    /** Copia `file` a la galería y lo borra de la carpeta privada. Si falla o se cancela, no queda nada a medias. */
    fun save(ctx: Context, file: File, audio: Boolean, isCanceled: () -> Boolean): Saved {
        val resolver = ctx.contentResolver
        val collection = collection(audio)
        // Como en escritorio, bajar otra vez el mismo video reemplaza el archivo anterior (si es de esta app), pero solo
        // cuando el nuevo ya está guardado: si la copia falla, el anterior se conserva.
        val previous = find(ctx, audio, file.name)

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, file.name)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeOf(file, audio))
            put(MediaStore.MediaColumns.RELATIVE_PATH, relative(audio))
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values) ?: throw UserError("No se pudo guardar el archivo en la galería.")
        try {
            resolver.openOutputStream(uri)?.use { out ->
                file.inputStream().use { input ->
                    val chunk = ByteArray(1 shl 20)
                    while (true) {
                        if (isCanceled()) throw CanceledError()
                        val n = input.read(chunk)
                        if (n < 0) break
                        out.write(chunk, 0, n)
                    }
                }
            } ?: throw UserError("No se pudo guardar el archivo en la galería.")
            if (isCanceled()) throw CanceledError()
            // 0 filas: no se publicó (p. ej. alguien borró la fila), así que el archivo anterior no se debe tocar.
            val published = resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            if (published == 0) throw UserError("No se pudo guardar el archivo en la galería.")
        } catch (e: Exception) {
            // Si la fila ya no existe, borrarla también falla: importa el error original.
            runCatching { resolver.delete(uri, null, null) }
            if (e is UserError || e is CanceledError) throw e
            if (e.message?.contains("ENOSPC") == true || e.message?.contains("No space") == true) {
                throw UserError("No hay espacio suficiente en el teléfono.")
            }
            throw UserError("No se pudo guardar el archivo en la galería.")
        }
        if (previous != null) replace(ctx, previous, uri, file.name)
        val size = file.length()
        // MediaStore puede renombrar el archivo si ya existe otro igual: se lee el nombre con el que quedó.
        val name = resolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        } ?: file.name
        file.delete()
        return Saved(uri, "${folder(audio)}/$name", size)
    }

    /** Borra el archivo anterior y le deja su nombre al nuevo (MediaStore lo guardó como "nombre (1)"). */
    private fun replace(ctx: Context, previous: Uri, uri: Uri, name: String) {
        try {
            if (ctx.contentResolver.delete(previous, null, null) == 0) return
            ctx.contentResolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.DISPLAY_NAME, name) }, null, null)
        } catch (_: Exception) {
            // Es de otra app (o de una instalación anterior): el nuevo se queda con el otro nombre.
        }
    }

    /** Archivo de esta app en la galería con ese nombre, o null. Sin permiso de almacenamiento, MediaStore solo muestra los propios. */
    private fun find(ctx: Context, audio: Boolean, name: String): Uri? = try {
        val collection = collection(audio)
        ctx.contentResolver.query(
            collection,
            arrayOf(MediaStore.MediaColumns._ID),
            "${MediaStore.MediaColumns.RELATIVE_PATH} IN (?, ?) AND ${MediaStore.MediaColumns.DISPLAY_NAME} = ?",
            arrayOf(relative(audio), "${relative(audio)}/", name),
            null
        )?.use { c -> if (c.moveToFirst()) ContentUris.withAppendedId(collection, c.getLong(0)) else null }
    } catch (_: Exception) {
        null
    }

    /** Archivo de la galería que corresponde a una ruta como la de `Saved.path`, o null si no es de la carpeta de la app. */
    fun uriFor(ctx: Context, path: String): Uri? {
        val audio = listOf(false, true).firstOrNull { folder(it) == path.substringBeforeLast('/') } ?: return null
        return find(ctx, audio, path.substringAfterLast('/'))
    }

    /** false si el usuario lo borró desde la galería o desde Archivos. */
    fun exists(ctx: Context, uri: Uri): Boolean = try {
        ctx.contentResolver.query(uri, arrayOf(MediaStore.MediaColumns._ID), null, null, null)?.use { it.count > 0 } ?: false
    } catch (_: Exception) {
        false
    }

    fun mimeType(ctx: Context, uri: Uri): String? = try {
        ctx.contentResolver.getType(uri)
    } catch (_: Exception) {
        null
    }
}
