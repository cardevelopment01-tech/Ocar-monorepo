import { describe, it, expect, vi, beforeEach } from 'vitest'

const get = vi.fn()
const post = vi.fn()
vi.mock('@/services/api', () => ({ api: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) } }))
vi.mock('@ocar/mobile-shared', () => ({ camelizeKeys: (x: unknown) => x }))

import { cardFor, type ActiveRide } from './assignment'
import { useAssignmentStore } from './useAssignmentStore'

const ride = (over: Partial<ActiveRide> = {}): ActiveRide => ({
  id: '5', status: 'accepted', originAddress: 'FC Project Road', destinationAddress: 'Puri', originLat: 20.9, originLng: 86.1,
  scheduledFor: null, cashDue: '2150.00', totalEstimated: '2150.00', paymentChannel: 'cash',
  assignment: { assignedBy: 'ops', acknowledged: false }, ...over,
} as ActiveRide)
const notFound = Object.assign(new Error('404'), { response: { status: 404 } })

describe('cardFor', () => {
  it('shows an unanswered assigned ride', () => {
    expect(cardFor(ride(), new Set())).toMatchObject({ rideId: '5', assignedBy: 'ops', pickup: 'FC Project Road', drop: 'Puri', fare: 2150, payLabel: 'Cash' })
  })
  it('shows nothing from an older server, once answered, or once the ride has moved on', () => {
    expect(cardFor({ ...ride(), assignment: undefined } as unknown as ActiveRide, new Set())).toBeNull()
    expect(cardFor(ride({ assignment: null }), new Set())).toBeNull()
    expect(cardFor(ride({ assignment: { assignedBy: 'ops', acknowledged: true } }), new Set())).toBeNull()
    expect(cardFor(ride(), new Set(['5']))).toBeNull()
    expect(cardFor(ride({ status: 'driver_arrived' }), new Set())).toBeNull()
  })
})

describe('useAssignmentStore', () => {
  beforeEach(() => { get.mockReset(); post.mockReset(); post.mockResolvedValue({}); useAssignmentStore.getState().reset() })

  it('keeps the card closed when the answer could not be sent, and sends it again next time', async () => {
    get.mockResolvedValue({ data: ride() })
    await useAssignmentStore.getState().check()
    post.mockRejectedValueOnce(new Error('offline'))
    useAssignmentStore.getState().answer('5')
    expect(useAssignmentStore.getState().ride).toBeNull()
    await useAssignmentStore.getState().check()
    expect(useAssignmentStore.getState().ride).toBeNull()
    expect(post).toHaveBeenCalledTimes(2)
    expect(post).toHaveBeenLastCalledWith('/api/v1/rides/5/acknowledge')
  })

  it('shows the card again if the same ride is given to the driver again', async () => {
    get.mockResolvedValue({ data: ride() })
    await useAssignmentStore.getState().check()
    useAssignmentStore.getState().answer('5')
    get.mockRejectedValueOnce(notFound)
    await useAssignmentStore.getState().check()
    await useAssignmentStore.getState().check()
    expect(useAssignmentStore.getState().ride?.rideId).toBe('5')
  })

  it('closes the card when the ride is gone, and keeps it through a network error', async () => {
    get.mockResolvedValueOnce({ data: ride() })
    await useAssignmentStore.getState().check()
    get.mockRejectedValueOnce(new Error('offline'))
    await useAssignmentStore.getState().check()
    expect(useAssignmentStore.getState().ride?.rideId).toBe('5')
    get.mockRejectedValueOnce(notFound)
    await useAssignmentStore.getState().check()
    expect(useAssignmentStore.getState().ride).toBeNull()
  })

  it('ignores an older answer that arrives late', async () => {
    let late: (v: unknown) => void = () => {}
    get.mockReturnValueOnce(new Promise((r) => { late = r }))
    const first = useAssignmentStore.getState().check()
    get.mockRejectedValueOnce(notFound)
    await useAssignmentStore.getState().check()
    late({ data: ride() })
    await first
    expect(useAssignmentStore.getState().ride).toBeNull()
  })
})
