package expo.modules.ocartracking

/*
 * The pinger's decisions, with no Android classes so they run in plain JVM unit tests.
 * Constants are the plan's PingerConfig; the acceptance rule is the Kotlin copy of src/services/location/locationPolicy.ts and is
 * checked against the same shared fixture (fixtures/acceptance.json) by both test suites.
 */

object PingerConfig {
  const val IDLE_FIX_INTERVAL_MS = 30_000L
  const val TIMER_INTERVAL_MS = 20_000L
  /** No fix for this long: the timer sends a heartbeat instead. */
  const val NO_FIX_HEARTBEAT_AFTER_MS = 45_000L
  const val HTTP_TIMEOUT_MS = 8_000
  const val BACKOFF_MIN_MS = 3_000L
  const val BACKOFF_MAX_MS = 30_000L
  /** Continuous failure for this long: give up and hand back to the JS path. */
  const val GIVE_UP_AFTER_MS = 10 * 60_000L
  /** Healthy = the last success was at most this long ago (well below the 300 s server tolerance). */
  const val HEALTHY_WINDOW_MS = 60_000L
  /** expo-location's foreground service gets this long to appear after start() before its absence counts. */
  const val FGS_STARTUP_GRACE_MS = 10_000L

  const val MAX_ACCURACY_M = 80.0
  const val DEGRADED_AFTER_MS = 120_000L
  const val DEGRADED_MAX_ACCURACY_M = 300.0
}

/** Copy of locationPolicy.ts: isAccurateEnough + shouldSendLivePosition. */
object Acceptance {
  fun isAccurateEnough(accuracyM: Double?): Boolean = accuracyM == null || accuracyM <= PingerConfig.MAX_ACCURACY_M

  fun shouldSendLive(accuracyM: Double?, msSinceLastLive: Long, hasActiveRide: Boolean): Boolean {
    if (isAccurateEnough(accuracyM)) return true
    return !hasActiveRide && accuracyM != null && accuracyM <= PingerConfig.DEGRADED_MAX_ACCURACY_M &&
      msSinceLastLive >= PingerConfig.DEGRADED_AFTER_MS
  }
}

data class Fix(val lat: Double, val lng: Double, val accuracyM: Double?, val heading: Double?, val speedMps: Double?, val timeMs: Long)

/** What to put on the wire for one ping. */
sealed class Ping {
  data class Location(val fix: Fix) : Ping()
  object Heartbeat : Ping()
}

/**
 * Decides what a new fix or a timer tick turns into. Pure: the caller passes the clock and the state it keeps.
 * An accurate fix goes out as a location, during a ride too: the server shows it live and keeps it out of the trail, which stays on the JS
 * path, so a ride whose JS tracking has gone quiet still moves on the rider's map. A rough fix goes out as a location only when idle and
 * nothing has been sent for 2 minutes; during a ride it is a heartbeat.
 */
object PingPolicy {
  fun onFix(fix: Fix, nowMs: Long, lastLiveSentAtMs: Long, rideActive: Boolean): Ping? {
    val since = if (lastLiveSentAtMs <= 0L) Long.MAX_VALUE else nowMs - lastLiveSentAtMs
    return if (Acceptance.shouldSendLive(fix.accuracyM, since, rideActive)) Ping.Location(fix) else Ping.Heartbeat
  }

  /** The 20 s timer: a heartbeat only when no fix has arrived for 45 s (a fix already sent a ping). */
  fun onTimer(nowMs: Long, lastFixAtMs: Long): Ping? =
    if (lastFixAtMs <= 0L || nowMs - lastFixAtMs >= PingerConfig.NO_FIX_HEARTBEAT_AFTER_MS) Ping.Heartbeat else null
}

/** Why the pinger stopped; reused in the `onPingerStopped` event and the `native pinger stopped` log line. */
enum class StopReason {
  STOPPED_BY_APP, TOKEN_INVALID, SESSION_REPLACED, BANNED, SESSION_ENDED, NATIVE_DISABLED, BACKOFF_TIMEOUT, FGS_DEAD, INIT_ERROR
}

/** What the transport result means for the pinger. Mirrors the plan's error contract. */
sealed class Outcome {
  object Ok : Outcome()
  /** 401 AUTH_TOKEN_EXPIRED: ask JS for a new token (once per expiry), keep going when it arrives. */
  object NeedNewToken : Outcome()
  data class Stop(val reason: StopReason) : Outcome()
  /** 422: throw this ping away. */
  object Drop : Outcome()
  /** 429: wait `retryAfterS` and retry; does not flip health (only a missing success for 60 s does). */
  data class RateLimited(val retryAfterS: Int) : Outcome()
  /** 5xx or a network error: back off and retry. */
  object Retry : Outcome()
}

object OutcomeMapper {
  fun map(status: Int, code: String?, retryAfterS: Int?): Outcome = when {
    status in 200..299 -> Outcome.Ok
    status == 401 && code == "AUTH_TOKEN_EXPIRED" -> Outcome.NeedNewToken
    status == 401 && code == "AUTH_SESSION_REPLACED" -> Outcome.Stop(StopReason.SESSION_REPLACED)
    status == 401 -> Outcome.Stop(StopReason.TOKEN_INVALID)
    status == 403 -> Outcome.Stop(StopReason.BANNED)
    status == 409 -> Outcome.Stop(StopReason.SESSION_ENDED)
    status == 410 -> Outcome.Stop(StopReason.NATIVE_DISABLED)
    status == 422 -> Outcome.Drop
    status == 429 -> Outcome.RateLimited((retryAfterS ?: 60).coerceIn(1, 300))
    else -> Outcome.Retry // 5xx, an unexpected 4xx, or -1 for no response
  }
}

/** Retry delays: 3 s doubling to 30 s with full jitter; gives up after 10 minutes of failure in a row. */
class Backoff(private val random: () -> Double = { Math.random() }) {
  private var attempt = 0
  private var failingSinceMs = 0L

  fun onSuccess() { attempt = 0; failingSinceMs = 0L }

  /** The delay before the next try, or null when it is time to give up. */
  fun onFailure(nowMs: Long): Long? {
    if (failingSinceMs == 0L) failingSinceMs = nowMs
    if (nowMs - failingSinceMs >= PingerConfig.GIVE_UP_AFTER_MS) return null
    val ceiling = minOf(PingerConfig.BACKOFF_MAX_MS, PingerConfig.BACKOFF_MIN_MS shl minOf(attempt, 10))
    attempt++
    return (random() * ceiling).toLong().coerceAtLeast(PingerConfig.BACKOFF_MIN_MS / 3)
  }
}

object Health {
  /** healthy = a success within the window and not waiting for a new token. A 429 does not count against it (the pinger just waits retry_after). */
  fun isHealthy(nowMs: Long, lastSuccessAtMs: Long, waitingOnToken: Boolean): Boolean =
    lastSuccessAtMs > 0L && nowMs - lastSuccessAtMs <= PingerConfig.HEALTHY_WINDOW_MS && !waitingOnToken
}
