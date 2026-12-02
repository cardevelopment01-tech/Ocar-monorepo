import { client as redis } from '@/db/redis'
import { driverDeviceHealthWritesKey } from '@/constants/redis-keys'
import { logger } from '@/lib/logger'
import { mergeDeviceHealth, type DiagnosticsReport } from './device-health'
import * as repo from './device-health.repository'

const log = logger.child({ module: 'device-health' })

// The endpoint had no write behind it until this table, so a looping or buggy client must not be able to turn every request into a database
// write. A real phone reports a few times a day (start, resume, an issue); 60 database writes per driver per hour is far above that.
export const MAX_WRITES_PER_DRIVER_PER_HOUR = 60
const WINDOW_SECONDS = 3600

/**
 * Keeps the driver's latest device health in driver_device_health. Never throws: this is a diagnostic on the side of a request that has
 * already been logged, so any failure (Redis, database) is a warning and the request still succeeds. A report that changes nothing writes nothing.
 */
export async function recordDeviceHealth(driverId: bigint, report: DiagnosticsReport): Promise<void> {
  try {
    const key = driverDeviceHealthWritesKey(driverId.toString())
    const n = await redis.incr(key)
    if (n === 1) await redis.expire(key, WINDOW_SECONDS)
    if (n > MAX_WRITES_PER_DRIVER_PER_HOUR) return
    const next = mergeDeviceHealth(await repo.getDeviceHealth(driverId), report, Date.now())
    if (next) await repo.upsertDeviceHealth(driverId, next)
  } catch (err) {
    log.warn({ err, driverId: driverId.toString() }, 'driver device health not stored')
  }
}
