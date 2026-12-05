import { describe, it, expect, vi } from 'vitest'

vi.mock('@/modules/notifications/notifications.repository', async (original) => ({ ...(await original<object>()), getDriverTokensByRideAlert: vi.fn() }))
vi.mock('@/db/client', () => ({ pool: { query: vi.fn() }, workerPool: { query: vi.fn() }, withTransaction: vi.fn() }))
vi.mock('@/db/redis', () => ({ client: {} }))
vi.mock('@/websocket/socket.server', () => ({ socketEvents: {}, getIO: vi.fn() }))
vi.mock('@/jobs/queues', () => ({ queues: {}, QUEUE_NAMES: {}, pushQueue: { add: vi.fn() } }))
vi.mock('@/modules/notifications/providers/push.provider', () => ({ sendPush: vi.fn() }))
vi.mock('@/modules/notifications/templates.service', () => ({ renderTemplate: vi.fn() }))

import * as repo from '@/modules/notifications/notifications.repository'
import { assignedRideChannel } from '@/modules/notifications/notifications.service'

describe('assignedRideChannel', () => {
  const tokens = (v3: string[], legacy: string[]) => vi.mocked(repo.getDriverTokensByRideAlert).mockResolvedValueOnce({ v3, legacy })

  it('uses the loud ring only when every phone has it', async () => {
    tokens(['a'], [])
    expect(await assignedRideChannel(9n)).toBe('ride_requests_v3')
  })
  it('falls back for an older phone, no phone, or a failed lookup', async () => {
    tokens(['a'], ['b'])
    expect(await assignedRideChannel(9n)).toBe('ride_requests_v2')
    tokens([], [])
    expect(await assignedRideChannel(9n)).toBe('ride_requests_v2')
    vi.mocked(repo.getDriverTokensByRideAlert).mockRejectedValueOnce(new Error('db'))
    expect(await assignedRideChannel(9n)).toBe('ride_requests_v2')
  })
})
