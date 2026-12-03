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
// The request only waits this long for Redis and the database; the work carries on, but a slow Redis or a saturated pool cannot stall the driver's call.
export const STORE_WAIT_MS = 2000

/**
 * Keeps the driver's latest device health in driver_device_health. Never throws: this is a diagnostic on the side of a request that has
 * already been logged, so any failure (Redis, database) is a warning and the request still succeeds. A report that changes nothing writes nothing.
 */
export async function recordDeviceHealth(driverId: bigint, report: DiagnosticsReport): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      log.warn({ driverId: driverId.toString() }, 'driver device health is slow; the request continues without waiting')
      resolve()
    }, STORE_WAIT_MS)
    void store(driverId, report).finally(() => { clearTimeout(timer); resolve() })
  })
}

async function store(driverId: bigint, report: DiagnosticsReport): Promise<void> {
  try {
    const key = driverDeviceHealthReportsKey(driverId.toString())
    // INCR and TTL in one transaction, then set the expiry whenever there is none: a first report, or a key whose EXPIRE was lost, can never
    // leave a driver blocked for good.
    const replies = await redis.multi().incr(key).ttl(key).exec()
    const count = Number(replies?.[0]?.[1])
    if (Number(replies?.[1]?.[1]) < 0) await redis.expire(key, WINDOW_SECONDS)
    if (!Number.isFinite(count)) return
    let toStore = report
    if (count > MAX_REPORTS_PER_DRIVER_PER_HOUR) {
      if (count === MAX_REPORTS_PER_DRIVER_PER_HOUR + 1) log.warn({ driverId: driverId.toString() }, 'driver device health reports over the hourly limit')
      // Past the limit only the process exits are kept: they are the one thing a dropped report cannot recover (the app clears its queue after the
      // 204), while events stay in the log. A report with no exits writes nothing, which is what the limit is for.
      if (!report.exits?.length) return
      toStore = { device: report.device, exits: report.exits }
    }
    await saveDeviceHealth(driverId, (prev) => mergeDeviceHealth(prev, toStore, Date.now()))
  } catch (err) {
    log.warn({ err, driverId: driverId.toString() }, 'driver device health not stored')
  }
}
