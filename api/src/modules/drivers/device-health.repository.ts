import { pool } from '@/db/client'
import type { DeviceHealthRow, ExitRecord } from './device-health'

const COLUMNS = `app_version, brand, model, sdk, total_mem_mb, battery_ignored, standby_bucket, bg_restricted, avail_mem_mb, snapshot_at,
  last_issue, last_issue_at, last_start_error, pinger_stop_reason, pinger_stopped_at, recent_exits`

type Raw = Omit<DeviceHealthRow, 'snapshot_at' | 'last_issue_at' | 'pinger_stopped_at'> & {
  snapshot_at: Date | null; last_issue_at: Date | null; pinger_stopped_at: Date | null; recent_exits: ExitRecord[]
}
const isoOrNull = (d: Date | null): string | null => (d ? d.toISOString() : null)

export async function getDeviceHealth(driverId: bigint): Promise<(DeviceHealthRow & { updated_at: string }) | null> {
  const res = await pool.query<Raw & { updated_at: Date }>(`SELECT ${COLUMNS}, updated_at FROM driver_device_health WHERE driver_id = $1`, [driverId])
  const r = res.rows[0]
  if (!r) return null
  return {
    ...r,
    snapshot_at: isoOrNull(r.snapshot_at), last_issue_at: isoOrNull(r.last_issue_at), pinger_stopped_at: isoOrNull(r.pinger_stopped_at),
    updated_at: r.updated_at.toISOString(),
  }
}

/** Insert or replace the driver's one row. The caller has already decided something changed (see mergeDeviceHealth). */
export async function upsertDeviceHealth(driverId: bigint, r: DeviceHealthRow): Promise<void> {
  await pool.query(
    `INSERT INTO driver_device_health (driver_id, app_version, brand, model, sdk, total_mem_mb, battery_ignored, standby_bucket, bg_restricted,
       avail_mem_mb, snapshot_at, last_issue, last_issue_at, last_start_error, pinger_stop_reason, pinger_stopped_at, recent_exits)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb)
     ON CONFLICT (driver_id) DO UPDATE SET
       app_version = EXCLUDED.app_version, brand = EXCLUDED.brand, model = EXCLUDED.model, sdk = EXCLUDED.sdk, total_mem_mb = EXCLUDED.total_mem_mb,
       battery_ignored = EXCLUDED.battery_ignored, standby_bucket = EXCLUDED.standby_bucket, bg_restricted = EXCLUDED.bg_restricted,
       avail_mem_mb = EXCLUDED.avail_mem_mb, snapshot_at = EXCLUDED.snapshot_at, last_issue = EXCLUDED.last_issue,
       last_issue_at = EXCLUDED.last_issue_at, last_start_error = EXCLUDED.last_start_error, pinger_stop_reason = EXCLUDED.pinger_stop_reason,
       pinger_stopped_at = EXCLUDED.pinger_stopped_at, recent_exits = EXCLUDED.recent_exits`,
    [driverId, r.app_version, r.brand, r.model, r.sdk, r.total_mem_mb, r.battery_ignored, r.standby_bucket, r.bg_restricted, r.avail_mem_mb,
      r.snapshot_at, r.last_issue, r.last_issue_at, r.last_start_error, r.pinger_stop_reason, r.pinger_stopped_at, JSON.stringify(r.recent_exits)],
  )
}
