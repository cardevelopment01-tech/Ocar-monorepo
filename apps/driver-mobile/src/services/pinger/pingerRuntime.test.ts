import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { StopReason } from './pinger'

type Handler = (e: { reason: StopReason }) => void
const native = vi.hoisted(() => ({
  startOk: true,
  handlers: {} as Record<string, (e: unknown) => void>,
  start: vi.fn(),
  stop: vi.fn(),
}))
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))
vi.mock('expo', () => ({
  requireOptionalNativeModule: () => ({
    start: (...a: unknown[]) => { native.start(...a); return native.startOk },
    updateToken: vi.fn(), setRideActive: vi.fn(), stop: () => native.stop(), status: () => ({ running: true, healthy: true, lastSuccessAgeS: 1, lastErrorCode: null }),
    addListener: (name: string, fn: (e: unknown) => void) => { native.handlers[name] = fn; return { remove: vi.fn() } },
  }),
}))

import * as runtime from './pingerRuntime'

const keys = vi.fn()
const stopped = vi.fn()

// Value: protects=the Crashlytics keys and the "pinger stopped" report say what the pinger really did, so rollout crash and pause numbers are split
// by the right arm; fails_when=the observer calls are dropped from start/stop/onStopped, or an app-requested stop is reported as a failure;
// why_new=the observer is new in this change; seam=the native module is faked; no_claim=anything about Kotlin behaviour.
describe('pingerRuntime observer', () => {
  beforeEach(() => {
    vi.clearAllMocks(); native.startOk = true
    runtime.onTrackingStopped()
    runtime.setPingerObserver({ keys, stopped })
    keys.mockClear()
  })

  it('reports cohort and writer as the token and the pinger change', () => {
    runtime.setPingToken('tok')
    expect(keys).toHaveBeenLastCalledWith({ cohort: true, writer: 'js' })
    runtime.onTrackingStarted()
    expect(keys).toHaveBeenLastCalledWith({ cohort: true, writer: 'native' })
    runtime.onTrackingStopped()
    expect(keys).toHaveBeenLastCalledWith({ cohort: false, writer: 'js' })
  })

  it('reports a stop the native side made, and goes back to the JS writer', () => {
    runtime.setPingToken('tok'); runtime.onTrackingStarted()
    ;(native.handlers['onPingerStopped'] as Handler)({ reason: 'BACKOFF_TIMEOUT' })
    expect(stopped).toHaveBeenCalledWith('BACKOFF_TIMEOUT')
    expect(keys).toHaveBeenLastCalledWith({ cohort: true, writer: 'js' })
  })

  it('does not report a stop the app asked for', () => {
    runtime.setPingToken('tok'); runtime.onTrackingStarted()
    ;(native.handlers['onPingerStopped'] as Handler)({ reason: 'STOPPED_BY_APP' })
    expect(stopped).not.toHaveBeenCalled()
  })

  it('reports INIT_ERROR when the native start is refused, and never claims the native writer', () => {
    native.startOk = false
    runtime.setPingToken('tok'); runtime.onTrackingStarted()
    expect(stopped).toHaveBeenCalledWith('INIT_ERROR')
    expect(keys).not.toHaveBeenCalledWith({ cohort: true, writer: 'native' })
  })

  it('an observer that throws never breaks tracking', () => {
    runtime.setPingerObserver({ keys: () => { throw new Error('boom') }, stopped: () => { throw new Error('boom') } })
    runtime.setPingToken('tok')
    expect(() => runtime.onTrackingStarted()).not.toThrow()
    expect(() => (native.handlers['onPingerStopped'] as Handler)({ reason: 'FGS_DEAD' })).not.toThrow()
  })
})
