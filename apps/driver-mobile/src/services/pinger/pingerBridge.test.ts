import { describe, expect, it, vi } from 'vitest'

// In plain node pingerRuntime cannot load (it imports react-native and expo), which is exactly the "no native module" case:
// every bridge call must be a quiet no-op and the JS path must keep sending.
describe('pingerBridge without a native pinger', () => {
  it('never throws and never claims native coverage', async () => {
    const b = await import('./pingerBridge')
    expect(() => b.setPingToken('tok')).not.toThrow()
    expect(() => b.setPingToken(undefined)).not.toThrow()
    expect(() => b.pingerTrackingStarted()).not.toThrow()
    expect(() => b.pingerTrackingStopped()).not.toThrow()
    expect(b.nativeIsCovering()).toBe(false)
  })
})

describe('pingerBridge with a native pinger', () => {
  it('says native is covering only while the runtime says JS should not send', async () => {
    const b = await import('./pingerBridge')
    const jsShouldSendIdlePing = vi.fn(() => false)
    b._useRuntimeForTests({ jsShouldSendIdlePing } as never)
    expect(b.nativeIsCovering()).toBe(true)
    jsShouldSendIdlePing.mockReturnValue(true)
    expect(b.nativeIsCovering()).toBe(false)
    jsShouldSendIdlePing.mockImplementation(() => { throw new Error('bridge paused') })
    expect(b.nativeIsCovering()).toBe(false)
    b._useRuntimeForTests(null)
  })
})
