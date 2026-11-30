import { describe, it, expect, vi, beforeEach } from 'vitest'

const covering = vi.hoisted(() => ({ on: true }))
const disk = vi.hoisted(() => ({ read: vi.fn(async () => '9' as string | null) }))
const api = vi.hoisted(() => ({ post: vi.fn(async () => ({ data: { sessionActive: true } })) }))
const socket = { connected: false }

vi.mock('@/services/pinger/pingerBridge', () => ({ nativeIsCovering: () => covering.on }))
vi.mock('@/store/useDriverSessionStore', () => ({ useDriverSessionStore: { getState: () => ({ sessionId: null, setOffline: vi.fn() }) } }))
vi.mock('./persistedSession', () => ({ readPersistedSessionId: disk.read, clearPersistedSessionId: vi.fn() }))

import { emitHeartbeat, resetHeartbeatForTests } from './locationSync'

// Value: protects=while the native pinger is healthy the JS heartbeat stays silent, so the server does not get two writers for one driver;
// fails_when=the nativeIsCovering() guard at the top of emitHeartbeat is removed or inverted; why_new=the native pinger is new in this change;
// seam=the bridge is mocked, so this does not prove the native side really answers healthy; no_claim=anything about the idle location tick in backgroundTask.
describe('driver heartbeat while the native pinger covers it', () => {
  beforeEach(() => { vi.clearAllMocks(); resetHeartbeatForTests(); covering.on = true; disk.read.mockResolvedValue('9') })

  it('sends nothing and does not even look up the session', async () => {
    await emitHeartbeat(100_000)
    expect(disk.read).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('still sends when the caller passes its own deps, which is how the JS path is exercised in tests', async () => {
    await emitHeartbeat(100_000, { socket, api } as unknown as Parameters<typeof emitHeartbeat>[1])
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('sends again the moment native stops covering', async () => {
    covering.on = false
    await emitHeartbeat(100_000, { socket, api } as unknown as Parameters<typeof emitHeartbeat>[1])
    expect(api.post).toHaveBeenCalledTimes(1)
  })
})
