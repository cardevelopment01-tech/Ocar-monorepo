package expo.modules.ocartracking

import android.content.pm.ApplicationInfo
import android.os.Build
import android.util.Log
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JS bridge for the in-process pinger (see Pinger). start/updateToken/stop/setRideActive/status, plus two events:
 * onPingerStopped { reason } and onTokenNeeded. Every call is safe to repeat and none throws into JS: a native failure
 * is reported as `false` or as an onPingerStopped with reason INIT_ERROR, and the JS path keeps working on its own.
 */
class OcarTrackingModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private var pinger: Pinger? = null

  private val listener = object : Pinger.Listener {
    override fun onStopped(reason: StopReason) { sendEvent("onPingerStopped", mapOf("reason" to reason.name)) }
    override fun onTokenNeeded() { sendEvent("onTokenNeeded") }
  }

  override fun definition() = ModuleDefinition {
    Name("OcarTracking")

    Events("onPingerStopped", "onTokenNeeded")

    OnDestroy { pinger?.release(); pinger = null }

    /** Starts the pinger. Returns false (nothing started) for a refused base URL (http in a release build), a missing permission, or any native error. */
    Function("start") { baseUrl: String, pingToken: String ->
      try {
        val ctx = context
        val p = pinger ?: Pinger(ctx, listener).also { pinger = it }
        val debuggable = (ctx.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        val version = try { ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: "" } catch (e: Exception) { "" }
        p.start(baseUrl, pingToken, version, Build.MANUFACTURER.lowercase(), debuggable)
      } catch (e: Throwable) {
        Log.w("OcarPinger", "native pinger stopped reason=${StopReason.INIT_ERROR} error=${e.javaClass.simpleName}")
        false
      }
    }

    Function("updateToken") { token: String -> pinger?.updateToken(token) }

    Function("setRideActive") { on: Boolean -> pinger?.setRideActive(on) }

    /** JS asked for the stop (tracking stopped, went offline, logged out): no onPingerStopped event. */
    Function("stop") { pinger?.stop(StopReason.STOPPED_BY_APP, false) }

    /** { running, healthy, lastSuccessAgeS (-1 = none yet), lastErrorCode }. */
    Function("status") {
      val s = pinger?.status()
      mapOf(
        "running" to (s?.running ?: false),
        "healthy" to (s?.healthy ?: false),
        "lastSuccessAgeS" to (s?.lastSuccessAgeS ?: -1L),
        "lastErrorCode" to s?.lastErrorCode,
      )
    }
  }
}
