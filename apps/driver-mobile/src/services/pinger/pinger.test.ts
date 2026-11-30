import { describe, expect, it, vi } from 'vitest'
import { createPingerClient, shouldJsSendIdlePing, type NativePinger, type NativeStatus } from './pinger'

const st = (o: Partial<NativeStatus> = {}): NativeStatus => ({ running: true, healthy: true, lastSuccessAgeS: 5, lastErrorCode: null, ...o })

function fake(over: Partial<NativePinger> = {}) {
  const handlers: Record<string, (e?: never) => void> = {}
  const native = {
    start: vi.fn(() => true), updateToken: vi.fn(), setRideActive: vi.fn(), stop: vi.fn(), status: vi.fn(() => st()),
    addListener: vi.fn((event: string, l: (e?: never) => void) => { handlers[event] = l; return { remove: vi.fn() } }),
    ...over,
  } as unknown as NativePinger
  return { native, handlers }
}

describe('shouldJsSendIdlePing (the handoff rule)', () => {
  it('stays silent only for a running, healthy pinger with a recent success', () => {
    expect(shouldJsSendIdlePing(st())).toBe(false)
    expect(shouldJsSendIdlePing(st({ lastSuccessAgeS: 60 }))).toBe(false)
  })
  it('sends when there is no status (module missing, poll failed or late)', () => {
    expect(shouldJsSendIdlePing(null)).toBe(true)
    expect(shouldJsSendIdlePing(undefined)).toBe(true)
  })
  it('sends when stopped, unhealthy, never succeeded, or the last success is older than 60 s even if the flag says healthy', () => {
    expect(shouldJsSendIdlePing(st({ running: false }))).toBe(true)
    expect(shouldJsSendIdlePing(st({ healthy: false }))).toBe(true)
    expect(shouldJsSendIdlePing(st({ lastSuccessAgeS: -1 }))).toBe(true)
    expect(shouldJsSendIdlePing(st({ lastSuccessAgeS: 61 }))).toBe(true)
  })
})

describe('createPingerClient', () => {
  it('does nothing and never throws without the native module', () => {
    const c = createPingerClient(null)
    expect(c.available).toBe(false)
    expect(c.start('https://x', 'tok')).toBe(false)
    c.updateToken('t'); c.setRideActive(true); c.stop()
    expect(c.readStatus()).toBeNull()
    expect(c.jsShouldSend()).toBe(true)
  })
  it('does not start without a ping token (driver not in the cohort)', () => {
    const { native } = fake()
    expect(createPingerClient(native).start('https://x', undefined)).toBe(false)
    expect(native.start).not.toHaveBeenCalled()
  })
  it('a native start that throws reports INIT_ERROR and leaves JS sending', () => {
    const { native } = fake({ start: vi.fn(() => { throw new Error('boom') }) })
    const c = createPingerClient(native)
    expect(c.start('https://x', 't')).toBe(false)
    expect(c.lastStopReason()).toBe('INIT_ERROR')
    expect(c.jsShouldSend()).toBe(true)
  })
  it('JS goes silent while the pinger is fresh and resumes the moment a poll throws or the pinger stops itself', () => {
    const onStopped = vi.fn()
    const { native, handlers } = fake()
    const c = createPingerClient(native, { onStopped })
    expect(c.start('https://x', 't')).toBe(true)
    expect(c.jsShouldSend()).toBe(false)
    ;(native.status as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => { throw new Error('bridge paused') })
    expect(c.jsShouldSend()).toBe(true)
    handlers['onPingerStopped']!({ reason: 'FGS_DEAD' } as never)
    expect(onStopped).toHaveBeenCalledWith('FGS_DEAD')
    expect(c.lastStopReason()).toBe('FGS_DEAD')
    expect(c.jsShouldSend()).toBe(true)
  })
  it('asks for a new token when the native side needs one, and forwards updates only while running', () => {
    const onTokenNeeded = vi.fn()
    const { native, handlers } = fake()
    const c = createPingerClient(native, { onTokenNeeded })
    c.updateToken('early')
    expect(native.updateToken).not.toHaveBeenCalled()
    c.start('https://x', 't')
    handlers['onTokenNeeded']!()
    expect(onTokenNeeded).toHaveBeenCalled()
    c.updateToken('fresh'); c.setRideActive(true)
    expect(native.updateToken).toHaveBeenCalledWith('fresh')
    expect(native.setRideActive).toHaveBeenCalledWith(true)
  })
  it('stop clears the state and tells native once', () => {
    const { native } = fake()
    const c = createPingerClient(native)
    c.start('https://x', 't'); c.stop()
    expect(native.stop).toHaveBeenCalledTimes(1)
    expect(c.readStatus()).toBeNull()
  })
})
