import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const loc = vi.hoisted(() => ({
  start: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  has: vi.fn(async () => true),
  emit: vi.fn(),
}))
vi.mock('expo-location', () => ({
  Accuracy: { High: 5, Balanced: 3 },
  startLocationUpdatesAsync: loc.start,
  stopLocationUpdatesAsync: loc.stop,
  hasStartedLocationUpdatesAsync: loc.has,
}))
vi.mock('expo-task-manager', () => ({ defineTask: vi.fn() }))
vi.mock('./locationSync', () => ({ emitLocationTick: loc.emit, emitHeartbeat: vi.fn(async () => undefined) }))
vi.mock('./trailBuffer', () => ({ trail: { add: vi.fn(async () => undefined), hasRide: vi.fn(async () => false) } }))
vi.mock('@/services/pinger/pingerBridge', () => ({ nativeIsCovering: () => false, pingerTrackingStarted: vi.fn(), pingerTrackingStopped: vi.fn() }))
vi.mock('@/services/location/persistedSession', () => ({ persistSessionId: vi.fn(), clearPersistedSessionId: vi.fn() }))

import { ensureBackgroundTracking, getLastTaskFixAt, getLastWatchFixAt, ingestFixes, startBackgroundTracking, stopBackgroundTracking } from './backgroundTask'
import { useDriverPositionStore } from './driverPositionStore'
import { useDriverSessionStore } from '@/store/useDriverSessionStore'
import { FRESH_FIX_MS, TASK_TAKEOVER_MS } from './trackingWatchPolicy'

// Value: protects=every fix goes through one path whichever source it came from; a foreground-fallback fix is dropped while the task delivers
// (two GPS clients on one ride would interleave and inflate billed distance); only the task's fixes count as "the OS is delivering" (so the
// fallback cannot hide a dead task from the health check); and the task is not restarted while fixes are evidently arriving (the library stops and
// restarts its location request on every second start); fails_when=the source rule, the takeover window, the noteFixSeen guard or the
// healthy-task skip is removed; why_new=on 2 Dec the task delivered nothing for 30 minutes and the app had one source and no watchdog;
// seam=none (expo-location, the sender and the trail are mocked); no_claim=that Android delivers anything (device test).

const fix = (lat: number, accuracy = 10) => ({ coords: { latitude: lat, longitude: 85.8, accuracy, heading: null, speed: null, altitude: null, altitudeAccuracy: null }, timestamp: Date.now() }) as never
const T0 = Date.parse('2026-12-02T10:00:00Z')

describe('ingestFixes', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    await stopBackgroundTracking() // clears the task clock
    useDriverSessionStore.getState().setOnline({ id: 's1', vehicleId: 1, categoryId: 2 })
    useDriverPositionStore.getState().reset()
  })
  afterEach(() => { vi.useRealTimers() })

  it('sends a task fix, shows it and counts it as the task delivering', async () => {
    await ingestFixes([fix(20.1)], 'task')
    expect(loc.emit).toHaveBeenCalledTimes(1)
    expect(useDriverPositionStore.getState().position?.lat).toBe(20.1)
    expect(useDriverPositionStore.getState().lastFixSeenAt).toBe(T0)
    expect(getLastTaskFixAt()).toBe(T0)
  })

  it('takes a watcher fix when the task has never delivered, and does not count it as the task', async () => {
    await ingestFixes([fix(20.2)], 'watch')
    expect(loc.emit).toHaveBeenCalledTimes(1)
    expect(useDriverPositionStore.getState().position?.lat).toBe(20.2)
    expect(useDriverPositionStore.getState().lastFixSeenAt).toBeNull() // the health check still sees a dead task
    expect(getLastTaskFixAt()).toBeNull()
    expect(getLastWatchFixAt()).toBe(T0)
  })

  it('drops a watcher fix while the task delivered within the takeover window, and takes it after', async () => {
    await ingestFixes([fix(20.1)], 'task')
    vi.setSystemTime(T0 + TASK_TAKEOVER_MS - 1)
    await ingestFixes([fix(20.5)], 'watch')
    expect(useDriverPositionStore.getState().position?.lat).toBe(20.1)
    expect(getLastWatchFixAt()).toBeNull() // a dropped fix proves nothing about the watcher
    vi.setSystemTime(T0 + TASK_TAKEOVER_MS)
    await ingestFixes([fix(20.6)], 'watch')
    expect(useDriverPositionStore.getState().position?.lat).toBe(20.6)
  })

  it('does nothing for an empty batch', async () => {
    await ingestFixes([], 'task')
    expect(getLastTaskFixAt()).toBeNull()
    expect(loc.emit).not.toHaveBeenCalled()
  })

  it('counts a rough task fix as the task delivering even though it is not sent', async () => {
    await ingestFixes([fix(20.3, 500)], 'task')
    expect(getLastTaskFixAt()).toBe(T0)
    expect(loc.emit).not.toHaveBeenCalled()
  })
})

describe('ensureBackgroundTracking', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    await stopBackgroundTracking()
    useDriverSessionStore.getState().setOnline({ id: 's1', vehicleId: 1, categoryId: 2 })
  })
  afterEach(() => { vi.useRealTimers() })

  it('starts the task when it has never delivered', async () => {
    await ensureBackgroundTracking()
    expect(loc.start).toHaveBeenCalledTimes(1)
  })

  it('does not restart a task that delivered a fix a moment ago', async () => {
    await startBackgroundTracking()
    await ingestFixes([fix(20.1)], 'task')
    loc.start.mockClear()
    vi.setSystemTime(T0 + FRESH_FIX_MS - 1)
    await ensureBackgroundTracking()
    expect(loc.start).not.toHaveBeenCalled()
  })

  it('re-registers on a resume once the last fix is no longer fresh (the service may have died while the app lived on)', async () => {
    await startBackgroundTracking()
    await ingestFixes([fix(20.1)], 'task')
    loc.start.mockClear()
    vi.setSystemTime(T0 + FRESH_FIX_MS)
    await ensureBackgroundTracking()
    expect(loc.start).toHaveBeenCalledTimes(1)
  })

  it('forgets the task clock when tracking stops, so a stale fix never counts as healthy next session', async () => {
    await startBackgroundTracking()
    await ingestFixes([fix(20.1)], 'task')
    await stopBackgroundTracking()
    expect(getLastTaskFixAt()).toBeNull()
    expect(getLastWatchFixAt()).toBeNull()
  })
})
