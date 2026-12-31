package com.kapta.descargador

import android.content.Intent
import android.os.Bundle
import com.getcapacitor.BridgeActivity
import java.util.UUID

class MainActivity : BridgeActivity() {
    private var restoring = false

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(KaptaPlugin::class.java)
        // Capacitor llama a onNewIntent con el intent inicial dentro de super.onCreate; si Android está restaurando la
        // pantalla, ese link ya se atendió.
        restoring = savedInstanceState != null
        savedInstanceState?.let(CommandBus::restore)
        super.onCreate(savedInstanceState)
        restoring = false
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!restoring) handleShare(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        CommandBus.save(outState)
    }

    override fun onResume() {
        super.onResume()
        visible = true
    }

    override fun onPause() {
        visible = false
        super.onPause()
    }

    /** "Compartir → Kapta Descargador" desde YouTube, TikTok, el navegador…: se analiza el primer link del texto. */
    private fun handleShare(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
        val url = Regex("""https?://\S+""", RegexOption.IGNORE_CASE).find(text)?.value ?: return
        CommandBus.post("analyze", url)
    }

    companion object {
        /** La interfaz está a la vista: no hace falta avisar con notificaciones. */
        @Volatile var visible = false
    }
}

/** Órdenes para la interfaz (AppCommand). Las que llegan antes de que se suscriba se guardan. */
object CommandBus {
    private val pending = mutableListOf<Pair<String, String>>()
    private var listener: ((String, String) -> Unit)? = null
    private val process = UUID.randomUUID().toString()

    @Synchronized
    fun post(type: String, url: String) {
        listener?.invoke(type, url) ?: pending.add(type to url)
    }

    @Synchronized
    fun attach(l: (String, String) -> Unit): List<Pair<String, String>> {
        listener = l
        return pending.toList().also { pending.clear() }
    }

    @Synchronized
    fun detach() {
        listener = null
    }

    /** Guarda las que nadie ha atendido, por si Android cierra el proceso antes de que se suscriba la interfaz. */
    @Synchronized
    fun save(out: Bundle) {
        out.putString(KEY_PROCESS, process)
        out.putStringArrayList(KEY_PENDING, ArrayList(pending.flatMap { listOf(it.first, it.second) }))
    }

    /** Las recupera solo en un proceso nuevo; en el mismo siguen en memoria o ya se atendieron. */
    fun restore(saved: Bundle) {
        if (saved.getString(KEY_PROCESS) == process) return
        saved.getStringArrayList(KEY_PENDING)?.chunked(2)?.forEach { (type, url) -> post(type, url) }
    }

    private const val KEY_PROCESS = "kapta.process"
    private const val KEY_PENDING = "kapta.pending"
}
