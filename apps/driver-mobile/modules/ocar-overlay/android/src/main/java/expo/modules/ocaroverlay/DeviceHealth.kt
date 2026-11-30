package expo.modules.ocaroverlay

import android.app.ActivityManager
import android.app.usage.UsageStatsManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.Debug
import android.os.PowerManager

/**
 * How often Android asked this process to shrink (onTrimMemory / onLowMemory) since it started: a direct sign of memory pressure on the
 * phone. Registered once when the module is created, so the count covers the whole process life.
 */
object TrimStats : ComponentCallbacks2 {
  private var registered = false
  var count = 0
    private set
  var lastLevel = 0
    private set

  @Synchronized fun register(context: Context) {
    if (registered) return
    registered = true
    context.applicationContext.registerComponentCallbacks(this)
  }

  @Synchronized override fun onTrimMemory(level: Int) { count += 1; lastLevel = level }
  @Synchronized override fun onLowMemory() { count += 1; lastLevel = ComponentCallbacks2.TRIM_MEMORY_COMPLETE }
  override fun onConfigurationChanged(newConfig: Configuration) {}
}

/** The phone, in the few facts that explain why one phone drops the app and another does not. */
fun deviceInfo(context: Context): Map<String, Any?> {
  val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
  val mem = ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
  return mapOf(
    "brand" to Build.MANUFACTURER,
    "model" to Build.MODEL,
    "sdk" to Build.VERSION.SDK_INT,
    "totalMemMb" to mem.totalMem / (1024 * 1024),
    "lowRam" to am.isLowRamDevice,
  )
}

/**
 * Read-only snapshot of what Android is doing to this app right now: the battery-optimisation switch, the standby bucket (10 active, 20 working
 * set, 30 frequent, 40 rare, 45 restricted), the "restrict background" switch, this process's memory and how often the system asked it to shrink.
 * Each part is guarded: a phone that refuses one still reports the rest.
 */
fun healthSnapshot(context: Context): Map<String, Any?> {
  val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
  val out = deviceInfo(context).toMutableMap()
  try {
    val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    out["batteryOptimizationsIgnored"] = pm.isIgnoringBatteryOptimizations(context.packageName)
  } catch (e: Exception) { out["batteryOptimizationsIgnored"] = null }
  out["standbyBucket"] = try {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) (context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager).appStandbyBucket else -1
  } catch (e: Exception) { -1 }
  out["backgroundRestricted"] = try {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) am.isBackgroundRestricted else false
  } catch (e: Exception) { null }
  try {
    val mem = ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
    val own = Debug.MemoryInfo().also { Debug.getMemoryInfo(it) }
    out["pssMb"] = own.totalPss / 1024
    out["availMemMb"] = mem.availMem / (1024 * 1024)
    out["lowMemory"] = mem.lowMemory
  } catch (e: Exception) { /* memory figures stay absent */ }
  out["trimCount"] = TrimStats.count
  out["lastTrimLevel"] = TrimStats.lastLevel
  return out
}
