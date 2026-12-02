import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => ({
  capture: vi.fn(),
  foreground: vi.fn(() => true),
  ensure: vi.fn(async () => undefined),
  setTrackingFailed: vi.fn(),
  fetchSession: vi.fn(async () => ({ id: '7' })),
}))
vi.mock('@ocar/mobile-shared', () => ({ captureError: m.capture }))
vi.mock('react-native', () => ({ AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) } }))
vi.mock('@/services/appForeground', () => ({ isAppInForeground: m.foreground }))
vi.mock('@/services/location/backgroundTask', () => ({ ensureBackgroundTracking: m.ensure, stopBackgroundTracking: vi.fn(async () => undefined) }))
vi.mock('@/services/socket', () => ({ connectSocket: vi.fn(), disconnectSocket: vi.fn() }))
vi.mock('@/store/useAuthStore', () => ({ useAuthStore: vi.fn() }))
vi.mock('./api', () => ({ fetchCurrentSession: m.fetchSession }))
vi.mock('@/store/useDriverSessionStore', () => ({
  useDriverSessionStore: { getState: () => ({ isOnline: true, sessionId: '7', setTrackingFailed: m.setTrackingFailed }) },
}))

import { resyncSessionFromServer } from './useSessionResync'

// Value: protects=an online driver who leaves the app while the session check is in flight is not shown a false "location sharing stopped"
// warning, and the app does not try to create the location service from the background (Android 14+ refuses it at once); fails_when=the
// foreground checks before the start or in the failure handler are removed; why_new=Android 14 made the refused start an immediate error;
// seam=none (the foreground check and the start are mocked); no_claim=that Android's refusal is what caused the field `not_running` events.
describe('resyncSessionFromServer tracking start', () => {
  let clock = Date.parse('2026-12-02T10:00:00Z')
  afterEach(() => { vi.useRealTimers() })
  beforeEach(() => {
    vi.useFakeTimers()
    clock += 60 * 60_000 // each test starts an hour later: the report is limited to one per 10 minutes
    vi.setSystemTime(clock)
    vi.clearAllMocks()
    m.foreground.mockReturnValue(true)
    m.ensure.mockResolvedValue(undefined)
    m.fetchSession.mockResolvedValue({ id: '7' })
  })

  it('starts tracking and clears the failed flag when the app is on screen', async () => {
    await resyncSessionFromServer()
    expect(m.ensure).toHaveBeenCalledTimes(1)
    expect(m.setTrackingFailed).toHaveBeenCalledWith(false, '7')
  })

  it('does not start tracking, and does not warn, when the driver left the app during the session check', async () => {
    m.foreground.mockReturnValue(false)
    await resyncSessionFromServer()
    expect(m.ensure).not.toHaveBeenCalled()
    expect(m.setTrackingFailed).not.toHaveBeenCalled()
  })

  it('flags a failed start when the app is on screen, and reports why to Sentry', async () => {
    m.ensure.mockRejectedValue(new Error('SecurityException'))
    await resyncSessionFromServer()
    expect(m.setTrackingFailed).toHaveBeenCalledWith(true, '7')
    expect(m.capture).toHaveBeenCalledWith(expect.objectContaining({ message: 'SecurityException' }), { where: 'resume_tracking' })
  })

  it('does not flag a start that failed after the driver left the app', async () => {
    m.ensure.mockImplementation(async () => { m.foreground.mockReturnValue(false); throw new Error('refused') })
    await resyncSessionFromServer()
    expect(m.setTrackingFailed).not.toHaveBeenCalled()
    expect(m.capture).not.toHaveBeenCalled() // Android's refusal after the driver left is expected, not a problem to report
  })

  it('sends at most one Sentry event per 10 minutes, however often the resume fails', async () => {
    m.ensure.mockRejectedValue(new Error('refused'))
    await resyncSessionFromServer()
    await resyncSessionFromServer()
    expect(m.capture).toHaveBeenCalledTimes(1)
    vi.setSystemTime(clock + 10 * 60_000)
    await resyncSessionFromServer()
    expect(m.capture).toHaveBeenCalledTimes(2)
    expect(m.setTrackingFailed).toHaveBeenCalledTimes(3) // the driver is still warned every time
  })
})
