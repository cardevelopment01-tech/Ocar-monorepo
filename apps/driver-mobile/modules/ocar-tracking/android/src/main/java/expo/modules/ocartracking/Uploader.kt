package expo.modules.ocartracking

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

/**
 * Sends one ping with the platform HttpURLConnection (no new dependency). https only, redirects never followed, the system trust store only
 * (no custom TrustManager or HostnameVerifier). `allowHttp` is a debug-build switch for a local or staging server; a release build passes false.
 * The token is only ever put in the Authorization header: never logged, never in an exception message.
 */
class Uploader(private val baseUrl: String, private val allowHttp: Boolean) {
  data class Result(val status: Int, val code: String?, val retryAfterS: Int?, val requestId: String?)

  private val url: URL? = run {
    val base = baseUrl.trimEnd('/')
    val okScheme = base.startsWith("https://") || (allowHttp && base.startsWith("http://"))
    if (!okScheme) null else try { URL("$base/api/v1/rides/sessions/ping") } catch (e: Exception) { null }
  }

  /** False when the base URL is not allowed (not https in a release build): the pinger refuses to start. */
  val usable: Boolean get() = url != null

  /** status -1 = no response (network error or timeout). Never throws. */
  fun send(token: String, ping: Ping, appVersion: String, brand: String): Result {
    val target = url ?: return Result(-1, null, null, null)
    var conn: HttpURLConnection? = null
    return try {
      conn = (target.openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = PingerConfig.HTTP_TIMEOUT_MS
        readTimeout = PingerConfig.HTTP_TIMEOUT_MS
        instanceFollowRedirects = false
        doOutput = true
        setRequestProperty("Authorization", "Bearer $token")
        setRequestProperty("Content-Type", "application/json")
        setRequestProperty("X-App-Version", appVersion)
        setRequestProperty("X-Device-Brand", brand)
      }
      conn.outputStream.use { it.write(body(ping).toByteArray(Charsets.UTF_8)) }
      val status = conn.responseCode
      val requestId = conn.getHeaderField("X-Request-Id")
      val retryAfter = conn.getHeaderField("Retry-After")?.trim()?.toIntOrNull()
      val text = (if (status >= 400) conn.errorStream else conn.inputStream)?.use { s ->
        val buf = ByteArray(4096); val n = s.read(buf); if (n > 0) String(buf, 0, n, Charsets.UTF_8) else ""
      } ?: ""
      Result(status, parseCode(text), retryAfter, requestId)
    } catch (e: IOException) {
      Result(-1, null, null, null)
    } catch (e: Exception) {
      Result(-1, null, null, null)
    } finally {
      conn?.disconnect()
    }
  }

  companion object {
    /** Numbers and an ISO timestamp only, so there is nothing to escape. Locale.ROOT keeps the decimal point a dot on every phone. */
    fun body(ping: Ping): String = when (ping) {
      is Ping.Heartbeat -> "{\"kind\":\"heartbeat\"}"
      is Ping.Location -> {
        val f = ping.fix
        val sb = StringBuilder("{\"kind\":\"location\"")
        sb.append(String.format(Locale.ROOT, ",\"lat\":%.7f,\"lng\":%.7f", f.lat, f.lng))
        if (f.heading != null && f.heading in 0.0..360.0) sb.append(String.format(Locale.ROOT, ",\"heading\":%.1f", f.heading))
        if (f.speedMps != null && f.speedMps >= 0.0) sb.append(String.format(Locale.ROOT, ",\"speed\":%.2f", f.speedMps))
        sb.append(",\"recordedAt\":\"").append(iso(f.timeMs)).append("\"}")
        sb.toString()
      }
    }

    /** UTC `yyyy-MM-ddTHH:mm:ss.SSSZ`, built by hand: java.time needs API 26 and the app supports older phones. */
    fun iso(ms: Long): String {
      val c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC"))
      c.timeInMillis = ms
      return String.format(
        Locale.ROOT, "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
        c.get(java.util.Calendar.YEAR), c.get(java.util.Calendar.MONTH) + 1, c.get(java.util.Calendar.DAY_OF_MONTH),
        c.get(java.util.Calendar.HOUR_OF_DAY), c.get(java.util.Calendar.MINUTE), c.get(java.util.Calendar.SECOND),
        c.get(java.util.Calendar.MILLISECOND),
      )
    }

    private val CODE_RE = Regex("\"code\"\\s*:\\s*\"([A-Z_]{3,40})\"")
    fun parseCode(text: String): String? = CODE_RE.find(text)?.groupValues?.get(1)
  }
}
