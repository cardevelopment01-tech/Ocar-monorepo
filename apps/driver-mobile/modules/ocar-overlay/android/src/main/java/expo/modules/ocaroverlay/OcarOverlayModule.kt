package expo.modules.ocaroverlay

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JS bridge for the floating Ocar icon (see OverlayIcon). All calls are cheap and safe to repeat: showIcon when it is already
 * showing and hideIcon when it is hidden are no-ops. The module never throws on a missing permission; it reports it.
 */
class OcarOverlayModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("OcarOverlay")

    /** The driver dropped the icon on the X. The app stops the location service, then calls exitApp. */
    Events("onIconDismissed")

    // On a JS reload the new module instance can be created before the old one is destroyed: clear the listener only if it is still ours.
    val dismissListener: () -> Unit = { sendEvent("onIconDismissed") }
    OnCreate {
      OverlayIcon.onDismissed = dismissListener
      appContext.reactContext?.let { try { TrimStats.register(it) } catch (e: Exception) { /* memory-pressure count stays 0 */ } }
    }
    OnDestroy { if (OverlayIcon.onDismissed === dismissListener) OverlayIcon.onDismissed = null }

    /** Turns the drag-to-close X on or off (it is off while the driver is on a ride). */
    Function("setDismissEnabled") { on: Boolean -> OverlayIcon.dismissEnabled = on }

    /** Stop the location service and end the app's process. Used after the app has stopped its own location tracking. */
    Function("exitApp") { OverlayIcon.exitApp(context) }

    /** The driver has allowed Ocar to display over other apps. */
    Function("hasPermission") { OverlayIcon.hasPermission(context) }

    /** Open this app's "Display over other apps" screen in system settings. */
    Function("openPermissionSettings") {
      val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
    }

    /** Show the floating icon. Returns false (and shows nothing) when the permission is missing. */
    Function("showIcon") { OverlayIcon.show(context) }

    Function("hideIcon") { OverlayIcon.hide(context) }

    Function("isIconShowing") { OverlayIcon.isShowing }

    /** A request is waiting (true) or no longer is (false): the icon wears a red dot that pulses while true. */
    Function("setAlert") { on: Boolean -> OverlayIcon.setAlert(on) }

    /**
     * Remove a delivered notification by its tag. Used when Ocar opens itself for a ride request: the push notification's channel
     * sound is already ringing, and the in-app ring starts as soon as Ocar is in front, so leaving it would ring twice.
     * A push notification message shown by the system is posted with id 0 and the message's tag; cancelling it also stops its sound.
     */
    Function("dismissNotification") { tag: String ->
      val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      nm.cancel(tag, 0)
    }

    /** Bring Ocar's existing task to the front. Returns false if the launch was refused. */
    Function("bringToFront") { OverlayIcon.bringToFront(context) }

    /**
     * Why Android ended this app's recent processes (API 30+; empty before that), plus the phone's RAM. The app reports it to the server on its
     * next start so "drivers go silent" can be traced to a cause: importance <= 125 means the app was killed while it was visible or running its
     * location service, which is the case that costs a driver rides. Read-only; never throws.
     */
    Function("getExitReasons") { max: Int ->
      val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      val exits: List<Map<String, Any?>> = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) emptyList() else try {
        am.getHistoricalProcessExitReasons(context.packageName, 0, max.coerceIn(1, 20)).map {
          mapOf(
            "at" to it.timestamp,
            "reason" to exitReasonName(it.reason),
            "importance" to it.importance,
            "pssMb" to it.pss / 1024,
            "rssMb" to it.rss / 1024,
            "description" to it.description?.take(120),
          )
        }
      } catch (e: Exception) { emptyList() }
      deviceInfo(context) + mapOf("exits" to exits)
    }

    /** What Android is doing to this app right now (battery switch, standby bucket, memory, memory-pressure count). Read-only; never throws. */
    Function("getHealth") { healthSnapshot(context) }
  }
}

private fun exitReasonName(reason: Int): String = when (reason) {
  ApplicationExitInfo.REASON_EXIT_SELF -> "exit_self"
  ApplicationExitInfo.REASON_SIGNALED -> "signaled"
  ApplicationExitInfo.REASON_LOW_MEMORY -> "low_memory"
  ApplicationExitInfo.REASON_CRASH -> "crash"
  ApplicationExitInfo.REASON_CRASH_NATIVE -> "crash_native"
  ApplicationExitInfo.REASON_ANR -> "anr"
  ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "init_failure"
  ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "permission_change"
  ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "excessive_resource_usage"
  ApplicationExitInfo.REASON_USER_REQUESTED -> "user_requested"
  ApplicationExitInfo.REASON_USER_STOPPED -> "user_stopped"
  ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "dependency_died"
  ApplicationExitInfo.REASON_OTHER -> "other"
  14 -> "freezer" // REASON_FREEZER, API 33
  15 -> "package_state_change"
  16 -> "package_updated"
  else -> "unknown_$reason"
}
