import { client as redis } from '@/db/redis'
import { driverSilentAlertKey } from '@/constants/redis-keys'
import { Gauge } from 'prom-client'
import { logger } from '@/lib/logger'
import { register } from '@/observability/registry'
import { notifyAllAdmins, notifyOwner } from '@/modules/notifications/notifications.service'
import * as repo from './rides.repository'

const log = logger.child({ module: 'silent-drivers' })

// A phone in a dead zone or tunnel is quiet for a minute or two, so ops is paged from 3 minutes of silence, once per silence episode (no
// repeats: the live map keeps showing who is still silent). The 10-minute "possibly stuck" flag on the ride (cleanup worker) is separate.
export const SILENT_ALERT_SECONDS = 180
// Only cleanup: an episode is identified by its last fix, so the key never needs to expire for correctness.
const KEY_TTL_SECONDS = 12 * 60 * 60

// How many drivers on a trip have sent no location fix for SILENT_ALERT_SECONDS, counted on each metrics scrape. One query per 30 s per server
// however often it is scraped. Every server reads the same database, so the Grafana rule ("Drivers silent on a trip", alerts-runtime.tf) uses max().
// A heartbeat does not count as a fix, so the native pinger cannot hide a driver here. On a failed count it reads 0 and logs a warning, never a stale number.
const SILENT_COUNT_CACHE_MS = 30_000
let silentCount: { at: number; n: number } | null = null
new Gauge({
  name: 'drivers_on_trip_silent',
  help: 'On-trip drivers with no location fix for 3 minutes',
  registers: [register],
  async collect() {
    try {
      if (!silentCount || Date.now() - silentCount.at >= SILENT_COUNT_CACHE_MS) {
        silentCount = { at: Date.now(), n: (await repo.findSilentOnTripDrivers(SILENT_ALERT_SECONDS)).length }
      }
      this.set(silentCount.n)
    } catch (err) {
      this.reset()
      log.warn({ err }, 'failed to count silent on-trip drivers for metrics')
    }
  },
})

export async function alertSilentDrivers(): Promise<void> {
  for (const d of await repo.findSilentOnTripDrivers(SILENT_ALERT_SECONDS)) {
    try {
      // NX: only the first sweep of this episode gets 'OK'. If Redis is down this throws and the driver is retried next minute.
      if ((await redis.set(driverSilentAlertKey(d.ride_id, d.last_fix_epoch), '1', 'EX', KEY_TTL_SECONDS, 'NX')) !== 'OK') continue
      const mins = Math.max(1, Math.round(d.silent_seconds / 60))
      await notifyAllAdmins({
        type: 'driver_gps_silent',
        title: 'Driver location lost',
        body: `${d.driver_name ?? 'A driver'} (ride ${d.ride_id}) has sent no location for ${mins} min. Phone the driver.`,
        rideId: BigInt(d.ride_id),
      })
      // Best effort: a driver with no push token still gets the in-app item, and a failure here must not hide the admin page above.
      try {
        await notifyOwner({
          ownerType: 'driver',
          ownerId: BigInt(d.driver_id),
          type: 'location_paused',
          title: "Your rider can't see your car",
          body: 'Tap to open Ocar so your rider can see your car again.',
          rideId: BigInt(d.ride_id),
        })
      } catch (err) {
        log.warn({ err, rideId: d.ride_id }, 'driver nudge failed')
      }
    } catch (err) {
      log.error({ err, rideId: d.ride_id }, 'silent-driver alert failed') // one bad ride must not skip the rest
    }
  }
}
