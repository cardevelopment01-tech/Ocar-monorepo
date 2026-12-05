import { describe, it, expect, vi, beforeEach } from 'vitest'

const add = vi.fn().mockResolvedValue({ id: 'j' })
vi.mock('@/db/client', () => ({ pool: { query: vi.fn() } }))
vi.mock('@/jobs/queues', () => ({ queues: { dispatch: { add: (...a: unknown[]) => add(...a) } }, QUEUE_NAMES: { DISPATCH: 'dispatch' } }))
vi.mock('@/lib/system-config', () => ({ getConfigValue: vi.fn() }))
vi.mock('@/modules/notifications/notifications.service', () => ({ notifyAllAdmins: vi.fn() }))

import { pool } from '@/db/client'
import { getConfigValue } from '@/lib/system-config'
import { notifyAllAdmins } from '@/modules/notifications/notifications.service'
import { startAssignment, getAssignment, acknowledgeAssignment, assignmentUnseenCheck } from '@/modules/rides/assignment.service'

const rows = (r: unknown[]) => vi.mocked(pool.query).mockResolvedValueOnce({ rows: r, rowCount: r.length } as never)

beforeEach(() => { vi.resetAllMocks(); add.mockResolvedValue({ id: 'j' }) })

describe('startAssignment', () => {
  it('records who assigned it and checks again in 2 minutes', async () => {
    rows([])
    await startAssignment(5n, 9n, 'ops')
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('assigned_by = $3'), [5n, 9n, 'ops'])
    expect(add).toHaveBeenCalledWith('assignment_unseen_check', { rideId: '5', driverId: '9' }, expect.objectContaining({ delay: 120_000 }))
  })
  it('never fails the assignment', async () => {
    vi.mocked(pool.query).mockRejectedValueOnce(new Error('column missing'))
    await expect(startAssignment(5n, 9n, 'ops')).resolves.toBeUndefined()
  })
})

describe('getAssignment', () => {
  it('says who assigned it and whether the driver answered', async () => {
    rows([{ assigned_by: 'reservation', driver_acknowledged_at: null }])
    expect(await getAssignment(5n, 9n)).toEqual({ assignedBy: 'reservation', acknowledged: false })
  })
  it('is null for a ride the driver accepted themselves, and when the read fails', async () => {
    rows([])
    expect(await getAssignment(5n, 9n)).toBeNull()
    vi.mocked(pool.query).mockRejectedValueOnce(new Error('down'))
    expect(await getAssignment(5n, 9n)).toBeNull()
  })
})

describe('acknowledgeAssignment', () => {
  it('stamps once, for the driver on the ride only', async () => {
    rows([{ ride_id: '5' }])
    await expect(acknowledgeAssignment(9n, 5n)).resolves.toEqual({ acknowledged: true })
    const sql = vi.mocked(pool.query).mock.calls[0]![0] as unknown as string
    expect(sql).toContain('COALESCE(a.driver_acknowledged_at, now())')
    expect(sql).toContain('r.driver_id = $2')
  })
  it('is a 404 for anyone else', async () => {
    rows([])
    await expect(acknowledgeAssignment(7n, 5n)).rejects.toMatchObject({ httpStatus: 404, code: 'ASSIGNMENT_NOT_FOUND' })
  })
})

describe('assignmentUnseenCheck', () => {
  it('tells ops when the driver has not answered and the switch is on', async () => {
    vi.mocked(getConfigValue).mockResolvedValue('true')
    rows([{ full_name: 'Ravi', phone: '9000000000' }])
    await assignmentUnseenCheck(5n, 9n)
    expect(notifyAllAdmins).toHaveBeenCalledTimes(1)
    expect(notifyAllAdmins).toHaveBeenCalledWith(expect.objectContaining({ type: 'assignment_unseen', rideId: 5n, body: expect.stringContaining('9000000000') }))
  })
  it('is silent when answered or moved on', async () => {
    vi.mocked(getConfigValue).mockResolvedValue('true')
    rows([])
    await assignmentUnseenCheck(5n, 9n)
    expect(notifyAllAdmins).not.toHaveBeenCalled()
  })
  it('is silent while the switch is off', async () => {
    vi.mocked(getConfigValue).mockResolvedValue('false')
    await assignmentUnseenCheck(5n, 9n)
    expect(pool.query).not.toHaveBeenCalled()
    expect(notifyAllAdmins).not.toHaveBeenCalled()
  })
})
