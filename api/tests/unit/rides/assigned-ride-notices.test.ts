import { describe, it, expect, vi, beforeEach } from 'vitest'

const add = vi.fn().mockResolvedValue({ id: 'job-1' })
vi.mock('@/db/client', () => ({ pool: { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) }, workerPool: { query: vi.fn() }, withTransaction: vi.fn() }))
vi.mock('@/db/redis', () => ({ client: { get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn() } }))
vi.mock('@/websocket/socket.server', () => ({
  socketEvents: { sendRideStatusUpdate: vi.fn(), sendDriverAssigned: vi.fn(), sendRideRequestExpired: vi.fn(), sendUserUpdate: vi.fn() },
  getIO: vi.fn(),
}))
vi.mock('@/jobs/queues', () => ({
  queues: new Proxy({}, { get: () => ({ add, getJob: vi.fn() }) }),
  QUEUE_NAMES: { DISPATCH: 'dispatch', NOTIFICATIONS: 'notifications', SCHEDULER: 'scheduler' },
  gpsFlushQueue: { add: vi.fn() }, pushQueue: { add: vi.fn() },
}))
vi.mock('@/modules/notifications/notifications.service', () => ({
  notifyOwner: vi.fn().mockResolvedValue({ id: 'n' }), notifyAllAdmins: vi.fn().mockResolvedValue(undefined),
  assignedRideChannel: vi.fn().mockResolvedValue('ride_requests_v3'),
}))
vi.mock('@/modules/rides/reservation.service', () => ({
  lateReleaseCounts: vi.fn().mockResolvedValue(new Map()), reservationClash: vi.fn().mockResolvedValue(null),
  reserveDriver: vi.fn(), confirmReservation: vi.fn(),
}))
vi.mock('@/modules/rides/rides.repository', () => ({
  getRideById: vi.fn(), getRideCoreById: vi.fn(), getAssignCandidates: vi.fn(), getEligibleDriverCategoryIds: vi.fn().mockResolvedValue([2]), cancelAllAssignments: vi.fn().mockResolvedValue([]),
  getCityBillingMode: vi.fn().mockResolvedValue('commission'), createRideAssignment: vi.fn(), acceptAssignment: vi.fn().mockResolvedValue([]),
  setForceAssignGraceJob: vi.fn(), logStatusHistory: vi.fn(), isAdvanceNotYetDue: vi.fn().mockResolvedValue(false),
  hasRideGpsActivity: vi.fn(), revertForceAssign: vi.fn(), clearForceAssignGraceJob: vi.fn(), getMinWalletBalance: vi.fn().mockResolvedValue(0),
  getCategoryUpgradeChain: vi.fn().mockResolvedValue([]), getRideStops: vi.fn().mockResolvedValue([]),
}))

import * as repo from '@/modules/rides/rides.repository'
import { notifyOwner } from '@/modules/notifications/notifications.service'
import { adminAssignDriver, forceAssignGraceCheck } from '@/modules/rides/rides.service'
import { pushDefaults } from '@/modules/notifications/notifications.registry'

const open = { id: 5n, user_id: 42, status: 'requested', category_id: 2, origin_city_id: 1, origin_lat: 20.2, origin_lng: 85.8, origin_address: 'FC Project Road', user_phone: '9000000000', driver_name: null }
const taken = { ...open, status: 'accepted', driver_id: 9, driver_name: 'Ravi' }

describe('admin Book (force assign)', () => {
  beforeEach(() => { vi.clearAllMocks() })

  async function book() {
    vi.mocked(repo.getRideById).mockResolvedValueOnce(open as never).mockResolvedValue(taken as never)
    vi.mocked(repo.getRideCoreById).mockResolvedValue(open as never)
    vi.mocked(repo.getAssignCandidates).mockResolvedValue([{ driver_id: '9', is_online: true, eligible: true, session_id: '3' }] as never)
    await adminAssignDriver(5n, 9n, 'force', true, 1n)
  }

  it('tells the rider a driver has accepted, with the driver name', async () => {
    await book()
    expect(add).toHaveBeenCalledWith('ride_accepted', expect.objectContaining({ rideId: '5', userId: '42', driverName: 'Ravi' }), expect.anything())
  })

  it('tells the driver where the pickup is', async () => {
    await book()
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ ownerType: 'driver', type: 'ride_force_assigned', body: expect.stringContaining('FC Project Road') }))
  })

  it('rings the driver on the channel picked for their phone, and does not expire within a minute', async () => {
    await book()
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ type: 'ride_force_assigned', channelId: 'ride_requests_v3' }))
    const d = pushDefaults('ride_force_assigned', 5n)
    expect(d.channelId).toBe('ride_requests_v2')
    expect(d.ttlSeconds).toBeGreaterThanOrEqual(240)
  })
})

describe('the safety revert of a booked ride', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('tells the driver it was taken off them and the rider that we are finding another', async () => {
    vi.mocked(repo.hasRideGpsActivity).mockResolvedValue(false)
    vi.mocked(repo.getRideCoreById).mockResolvedValue(taken as never)
    vi.mocked(repo.revertForceAssign).mockResolvedValue(true as never)
    await forceAssignGraceCheck(5n, 9n)
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ ownerType: 'driver', ownerId: 9n, type: 'ride_cancelled' }))
    expect(notifyOwner).toHaveBeenCalledWith(expect.objectContaining({ ownerType: 'user', ownerId: 42n, type: 'advance_searching' }))
  })

  it('stays quiet when the ride was not reverted', async () => {
    vi.mocked(repo.hasRideGpsActivity).mockResolvedValue(false)
    vi.mocked(repo.getRideCoreById).mockResolvedValue(taken as never)
    vi.mocked(repo.revertForceAssign).mockResolvedValue(false as never)
    await forceAssignGraceCheck(5n, 9n)
    expect(notifyOwner).not.toHaveBeenCalled()
  })

  it('still searches again if a message cannot be sent', async () => {
    vi.mocked(repo.hasRideGpsActivity).mockResolvedValue(false)
    vi.mocked(repo.getRideCoreById).mockResolvedValue(taken as never)
    vi.mocked(repo.revertForceAssign).mockResolvedValue(true as never)
    vi.mocked(notifyOwner).mockRejectedValue(new Error('push down'))
    await forceAssignGraceCheck(5n, 9n)
    expect(add).toHaveBeenCalledWith('broadcast_ride', expect.anything(), expect.anything())
  })
})
