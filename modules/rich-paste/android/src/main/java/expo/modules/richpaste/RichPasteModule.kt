package expo.modules.richpaste

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.view.ContentInfo
import android.view.OnReceiveContentListener
import android.view.View
import android.view.ViewTreeObserver
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.WeakHashMap
import java.util.concurrent.Executors

/** Inputs whose nativeID starts with this take images. */
private const val INPUT_PREFIX = "rich-paste"

/** terminal.put takes at most this much. */
private const val MAX_BYTES = 8 * 1024 * 1024

// Images into text fields: what a keyboard inserts (Gboard's clipboard, stickers,
// GIFs) and what the field's own Paste brings. Android 12's receive-content API
// does both, and it advertises image/* to the keyboard so Gboard offers them.
// React Native's TextInput has no prop for it, so fields opt in by nativeID and
// get the listener when they take focus. Text still goes in as usual.
class RichPasteModule : Module() {
  private val wired: MutableSet<View> = Collections.newSetFromMap(WeakHashMap())
  private var watched: WeakReference<Activity>? = null
  private val encoder = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("RichPaste")
    Events("onImage")

    /** Starts watching the current screen's fields; false where Android is too old. */
    Function("start") {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return@Function false
      val activity = appContext.currentActivity ?: return@Function false
      activity.runOnUiThread { watch(activity) }
      true
    }
  }

  private fun watch(activity: Activity) {
    if (watched?.get() === activity) return
    watched = WeakReference(activity)
    val focus = ViewTreeObserver.OnGlobalFocusChangeListener { _, now -> if (now is EditText) wire(now) }
    activity.window.decorView.viewTreeObserver.addOnGlobalFocusChangeListener(focus)
    (activity.currentFocus as? EditText)?.let(::wire)
  }

  private fun wire(view: EditText) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
    val input = nativeId(view)?.takeIf { it.startsWith(INPUT_PREFIX) } ?: return
    if (!wired.add(view)) return
    view.setOnReceiveContentListener(arrayOf("image/*"), listener(input))
    // The keyboard read the field's content types when it connected; have it read them again.
    (view.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).restartInput(view)
  }

  // Takes the images and hands the rest (text) back for the field to insert.
  private fun listener(input: String) = OnReceiveContentListener { view, payload ->
    val clip = payload.clip
    val items = (0 until clip.itemCount).map { clip.getItemAt(it) }
    val (images, rest) = items.partition { item -> item.uri?.let { isImage(view.context, it) } == true }
    if (images.isNotEmpty()) take(view.context, input, images.mapNotNull { it.uri })
    when {
      images.isEmpty() -> payload
      rest.isEmpty() -> null
      else -> ContentInfo.Builder(payload).setClip(ClipData(clip.description, rest.first()).apply { rest.drop(1).forEach(::addItem) }).build()
    }
  }

  private fun isImage(context: Context, uri: Uri) = context.contentResolver.getType(uri)?.startsWith("image/") == true

  // Read while the keyboard's grant on the URI still holds, encode off the UI thread.
  private fun take(context: Context, input: String, images: List<Uri>) {
    for (uri in images) {
      val mime = context.contentResolver.getType(uri) ?: "image/png"
      val bytes = try {
        context.contentResolver.openInputStream(uri)?.use { stream -> readAtMost(stream, MAX_BYTES + 1) }
      } catch (e: Exception) {
        null
      }
      when {
        bytes == null -> sendEvent("onImage", mapOf("input" to input, "mime" to mime, "error" to "unreadable"))
        bytes.size > MAX_BYTES -> sendEvent("onImage", mapOf("input" to input, "mime" to mime, "error" to "too_big"))
        else -> encoder.execute {
          sendEvent("onImage", mapOf("input" to input, "mime" to mime, "data" to Base64.encodeToString(bytes, Base64.NO_WRAP)))
        }
      }
    }
  }

  private fun readAtMost(stream: java.io.InputStream, limit: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(64 * 1024)
    while (out.size() < limit) {
      val n = stream.read(buf)
      if (n < 0) break
      out.write(buf, 0, n)
    }
    return out.toByteArray()
  }

  // React Native keeps a view's nativeID as a tag under its own resource id.
  private fun nativeId(view: View): String? {
    val id = view.resources.getIdentifier("view_tag_native_id", "id", view.context.packageName)
    return if (id == 0) null else view.getTag(id) as? String
  }
}
