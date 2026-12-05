import { pool } from '@/db/client'
import { queues, QUEUE_NAMES } from '@/jobs/queues'
import { getConfigValue } from '@/lib/system-config'
import { logger } from '@/lib/logger'
import { ASSIGNMENT_UNSEEN_ALERT_MINUTES } from '@/constants/limits'
import { notifyAllAdmins } from '@/modules/notifications/notifications.service'

// A ride the driver did not pick themselves (an admin booked them, or their reservation started) and whether they have said they saw it.

const log = logger.child({ module: 'ride-assignment' })

export type AssignedBy = 'ops' | 'reservation'
export type Assignment = { assignedBy: AssignedBy; acknowledged: boolean }

/** Call after the assignment has happened. Never throws: the ride is the driver's whether or not this bookkeeping works. */
export async function startAssignment(rideId: bigint, driverId: bigint, by: AssignedBy): Promise<void> {
  try {
    await pool.query(
      `UPDATE ride_assignments SET assigned_by = $3, driver_acknowledged_at = NULL
        WHERE ride_id = $1 AND driver_id = $2 AND status = 'accepted'`,
      [rideId, driverId, by])
    await queues[QUEUE_NAMES.DISPATCH].add(
      'assignment_unseen_check',
      { rideId: rideId.toString(), driverId: driverId.toString() },
      { delay: ASSIGNMENT_UNSEEN_ALERT_MINUTES * 60_000, attempts: 1, removeOnComplete: true })
  } catch (err) {
    log.error({ err, rideId: rideId.toString() }, 'could not record the assignment')
  }
}

export async function getAssignment(rideId: bigint, driverId: bigint): Promise<Assignment | null> {
  try {
    const res = await pool.query<{ assigned_by: AssignedBy; driver_acknowledged_at: Date | null }>(
      `SELECT assigned_by, driver_acknowledged_at FROM ride_assignments
        WHERE ride_id = $1 AND driver_id = $2 AND status = 'accepted' AND assigned_by IS NOT NULL`,
      [rideId, driverId])
    const row = res.rows[0]
    return row ? { assignedBy: row.assigned_by, acknowledged: row.driver_acknowledged_at != null } : null
  } catch (err) {
    // The active ride must still load.
    log.error({ err, rideId: rideId.toString() }, 'could not read the assignment')
    return null
  }
}

export async function acknowledgeAssignment(driverId: bigint, rideId: bigint): Promise<{ acknowledged: true }> {
  const res = await pool.query(
    `UPDATE ride_assignments a SET driver_acknowledged_at = COALESCE(a.driver_acknowledged_at, now())
       FROM rides r
      WHERE a.ride_id = $1 AND a.driver_id = $2 AND a.status = 'accepted' AND a.assigned_by IS NOT NULL
        AND r.id = a.ride_id AND r.driver_id = $2
      RETURNING a.ride_id`,
    [rideId, driverId])
  if (!res.rows.length) throw Object.assign(new Error('No assigned ride to acknowledge'), { httpStatus: 404, code: 'ASSIGNMENT_NOT_FOUND' })
  return { acknowledged: true }
}

/**
 * Tells ops a driver has not answered an assigned ride. Behind a switch that stays off until the driver release has rolled out:
 * installed apps cannot answer, so every assignment to them would alert.
 */
export async function assignmentUnseenCheck(rideId: bigint, driverId: bigint): Promise<void> {
  if ((await getConfigValue('assignment_unseen_alert_enabled', 'false')) !== 'true') return
  const res = await pool.query<{ full_name: string | null; phone: string }>(
    `SELECT d.full_name, d.phone FROM ride_assignments a
       JOIN rides r ON r.id = a.ride_id AND r.driver_id = a.driver_id AND r.status = 'accepted'
       JOIN drivers d ON d.id = a.driver_id
      WHERE a.ride_id = $1 AND a.driver_id = $2 AND a.status = 'accepted'
        AND a.assigned_by IS NOT NULL AND a.driver_acknowledged_at IS NULL`,
    [rideId, driverId])
  const driver = res.rows[0]
  if (!driver) return
  await notifyAllAdmins({
    type: 'assignment_unseen', rideId,
    title: 'Driver has not seen the assigned ride',
    body: `Ride #${rideId}: ${driver.full_name ?? 'the driver'} (${driver.phone}) has not answered in ${ASSIGNMENT_UNSEEN_ALERT_MINUTES} minutes. Please call them.`,
  })
}
