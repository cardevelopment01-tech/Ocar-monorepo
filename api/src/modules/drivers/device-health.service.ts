import { client as redis } from '@/db/redis'
import { driverDeviceHealthReportsKey } from '@/constants/redis-keys'
import { logger } from '@/lib/logger'
import { mergeDeviceHealth, type DiagnosticsReport } from './device-health'
import { saveDeviceHealth } from './device-health.repository'

const log = logger.child({ module: 'device-health' })

// The endpoint had no write behind it until this table, so a looping or buggy client must not turn every request into database work. A real
// phone reports a few times a day (start, resume, an issue); 60 reports per driver per hour is far above that. The count is of reports
// processed, not of rows written, which keeps the cap simple and strict.
export const MAX_REPORTS_PER_DRIVER_PER_HOUR = 60
const WINDOW_SECONDS = 3600

/**
 * Keeps the driver's latest device health in driver_device_health. Never throws: this is a diagnostic on the side of a request that has
 * already been logged, so any failure (Redis, database) is a warning and the request still succeeds. A report that changes nothing writes nothing.
 */
export async function recordDeviceHealth(driverId: bigint, report: DiagnosticsReport): Promise<void> {
  try {
    const key = driverDeviceHealthReportsKey(driverId.toString())
    // INCR and TTL in one transaction, then set the expiry whenever there is none: a first report, or a key whose EXPIRE was lost, can never
    // leave a driver blocked for good.
    const replies = await redis.multi().incr(key).ttl(key).exec()
    const count = Number(replies?.[0]?.[1])
    if (Number(replies?.[1]?.[1]) < 0) await redis.expire(key, WINDOW_SECONDS)
    if (!Number.isFinite(count) || count > MAX_REPORTS_PER_DRIVER_PER_HOUR) return
    await saveDeviceHealth(driverId, (prev) => mergeDeviceHealth(prev, report, Date.now()))
  } catch (err) {
    log.warn({ err, driverId: driverId.toString() }, 'driver device health not stored')
  }
}
