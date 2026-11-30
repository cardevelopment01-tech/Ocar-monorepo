package expo.modules.ocartracking

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.location.Location
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority

/**
 * The in-process keep-alive. It runs inside the process expo-location's foreground service already keeps alive (no second service, no second
 * notification): fused location callbacks on its own thread, a 20 s timer, and one HTTP client. Everything below runs on that one thread, so
 * the state needs no locks; only status() and the setters are called from other threads and read volatile fields.
 * No wake lock. Nothing here is ever written to disk. The token lives in memory and is wiped on stop. Logs carry codes and request ids, never
 * the token or coordinates.
 */
class Pinger(private val context: Context, private val listener: Listener) {
  interface Listener {
    fun onStopped(reason: StopReason)
    fun onTokenNeeded()
  }

  data class Status(val running: Boolean, val healthy: Boolean, val lastSuccessAgeS: Long, val lastErrorCode: String?)

  private val clock: () -> Long = { SystemClock.elapsedRealtime() }
  private val thread = HandlerThread("ocar-pinger").apply { start() }
  private val handler = Handler(thread.looper)
  private val client: FusedLocationProviderClient = LocationServices.getFusedLocationProviderClient(context)
  private val backoff = Backoff()

  @Volatile private var running = false
  @Volatile private var token: String? = null
  @Volatile private var rideActive = false
  @Volatile private var lastSuccessAt = 0L
  @Volatile private var lastErrorCode: String? = null
  @Volatile private var waitingOnToken = false

  private var uploader: Uploader? = null
  private var appVersion = ""
  private var brand = ""
  private var startedAt = 0L
  private var lastFixAt = 0L
  private var lastLiveSentAt = 0L
  private var notBefore = 0L
  private var tokenAsked = false
  private var droppedCount = 0

  private val callback = object : LocationCallback() {
    override fun onLocationResult(result: LocationResult) {
      val loc = result.lastLocation ?: return
      if (running) onFix(loc)
    }
  }

  private val tick = object : Runnable {
    override fun run() {
      if (!running) return
      try { onTimer() } catch (e: Exception) { Log.w(TAG, "timer failed: ${e.javaClass.simpleName}") }
      if (running) handler.postDelayed(this, PingerConfig.TIMER_INTERVAL_MS)
    }
  }

  /** Returns false (and starts nothing) when the base URL is not allowed or location permission is missing. */
  @SuppressLint("MissingPermission")
  fun start(baseUrl: String, firstToken: String, version: String, deviceBrand: String, allowHttp: Boolean): Boolean {
    if (running) { updateToken(firstToken); return true }
    val up = Uploader(baseUrl, allowHttp)
    if (!up.usable) return false
    uploader = up; appVersion = version; brand = deviceBrand
    token = firstToken; waitingOnToken = false; tokenAsked = false
    lastSuccessAt = 0L; lastErrorCode = null; lastFixAt = 0L; lastLiveSentAt = 0L; notBefore = 0L
    startedAt = clock()
    running = true
    return try {
      val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, PingerConfig.IDLE_FIX_INTERVAL_MS).build()
      client.requestLocationUpdates(req, callback, thread.looper)
      handler.postDelayed(tick, PingerConfig.TIMER_INTERVAL_MS)
      true
    } catch (e: SecurityException) {
      running = false; token = null
      false
    }
  }

  fun updateToken(newToken: String) { token = newToken; waitingOnToken = false; tokenAsked = false; notBefore = 0L }

  fun setRideActive(on: Boolean) { rideActive = on }

  /** Stops the pinger, wipes the token. Safe to call twice. `notify` is false when JS asked for the stop itself. */
  fun stop(reason: StopReason, notify: Boolean) {
    if (!running) return
    running = false
    token = null
    handler.removeCallbacksAndMessages(null)
    try { client.removeLocationUpdates(callback) } catch (e: Exception) { /* already gone */ }
    Log.i(TAG, "native pinger stopped reason=$reason lastError=$lastErrorCode")
    if (notify) listener.onStopped(reason)
  }

  fun status(): Status {
    val now = clock()
    val age = if (lastSuccessAt > 0L) (now - lastSuccessAt) / 1000 else -1L
    return Status(running, running && Health.isHealthy(now, lastSuccessAt, waitingOnToken), age, lastErrorCode)
  }

  fun release() { stop(StopReason.STOPPED_BY_APP, false); thread.quitSafely() }

  private fun onFix(loc: Location) {
    val now = clock()
    lastFixAt = now
    val fix = Fix(
      loc.latitude, loc.longitude,
      if (loc.hasAccuracy()) loc.accuracy.toDouble() else null,
      if (loc.hasBearing()) loc.bearing.toDouble() else null,
      if (loc.hasSpeed()) loc.speed.toDouble() else null,
      loc.time,
    )
    val ping = PingPolicy.onFix(fix, now, lastLiveSentAt, rideActive) ?: return
    if (send(ping) && ping is Ping.Location) lastLiveSentAt = now
  }

  private fun onTimer() {
    val now = clock()
    if (now - startedAt > PingerConfig.FGS_STARTUP_GRACE_MS && !foregroundServiceAlive()) {
      stop(StopReason.FGS_DEAD, true)
      return
    }
    val ping = PingPolicy.onTimer(now, lastFixAt) ?: return
    send(ping)
  }

  /** expo-location's foreground service is what protects the process; without it a healthy-looking pinger is unprotected. */
  @Suppress("DEPRECATION")
  private fun foregroundServiceAlive(): Boolean = try {
    val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    am.getRunningServices(Int.MAX_VALUE).any { it.service.className == LOCATION_SERVICE_CLASS && it.service.packageName == context.packageName }
  } catch (e: Exception) {
    true // cannot tell: do not stop a working pinger on a guess
  }

  /** True when the server accepted it. */
  private fun send(ping: Ping): Boolean {
    val now = clock()
    val tk = token ?: return false
    val up = uploader ?: return false
    if (waitingOnToken || now < notBefore) return false
    val r = up.send(tk, ping, appVersion, brand)
    return when (val outcome = OutcomeMapper.map(r.status, r.code, r.retryAfterS)) {
      is Outcome.Ok -> { backoff.onSuccess(); lastSuccessAt = clock(); lastErrorCode = null; true }
      is Outcome.NeedNewToken -> {
        lastErrorCode = r.code
        waitingOnToken = true
        if (!tokenAsked) { tokenAsked = true; listener.onTokenNeeded() }
        false
      }
      is Outcome.Stop -> { lastErrorCode = r.code; Log.i(TAG, "ping refused status=${r.status} code=${r.code} requestId=${r.requestId}"); stop(outcome.reason, true); false }
      is Outcome.Drop -> { droppedCount++; lastErrorCode = r.code; Log.w(TAG, "ping dropped (422) total=$droppedCount requestId=${r.requestId}"); false }
      is Outcome.RateLimited -> { notBefore = clock() + outcome.retryAfterS * 1000L; lastErrorCode = r.code; false }
      is Outcome.Retry -> {
        lastErrorCode = r.code ?: "NETWORK"
        val delay = backoff.onFailure(clock())
        if (delay == null) stop(StopReason.BACKOFF_TIMEOUT, true) else notBefore = clock() + delay
        false
      }
    }
  }

  companion object {
    private const val TAG = "OcarPinger"
    private const val LOCATION_SERVICE_CLASS = "expo.modules.location.services.LocationTaskService"
  }
}
