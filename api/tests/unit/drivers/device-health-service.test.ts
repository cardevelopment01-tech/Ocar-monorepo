import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/db/redis', () => ({ client: { incr: vi.fn(), expire: vi.fn() } }))
vi.mock('@/modules/drivers/device-health.repository', () => ({ getDeviceHealth: vi.fn(), upsertDeviceHealth: vi.fn() }))

import { client as redis } from '@/db/redis'
import * as repo from '@/modules/drivers/device-health.repository'
import { recordDeviceHealth, MAX_WRITES_PER_DRIVER_PER_HOUR } from '@/modules/drivers/device-health.service'

const report = { device: { brand: 'vivo', model: 'V2648', sdk: 36, totalMemMb: 7286, appVersion: '1.5.1' } }

describe('recordDeviceHealth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(redis.incr).mockResolvedValue(1)
    vi.mocked(redis.expire).mockResolvedValue(1)
    vi.mocked(repo.getDeviceHealth).mockResolvedValue(null)
    vi.mocked(repo.upsertDeviceHealth).mockResolvedValue(undefined)
  })

  it('stores a first report and starts the hourly window', async () => {
    await recordDeviceHealth(7n, report)
    expect(redis.expire).toHaveBeenCalledWith('driver:devhealth:writes:7', 3600)
    expect(repo.upsertDeviceHealth).toHaveBeenCalledWith(7n, expect.objectContaining({ brand: 'vivo', app_version: '1.5.1' }))
  })

  it('does not restart the window on later reports', async () => {
    vi.mocked(redis.incr).mockResolvedValue(5)
    await recordDeviceHealth(7n, report)
    expect(redis.expire).not.toHaveBeenCalled()
  })

  it('stops writing past the hourly limit, without reading the database', async () => {
    vi.mocked(redis.incr).mockResolvedValue(MAX_WRITES_PER_DRIVER_PER_HOUR + 1)
    await recordDeviceHealth(7n, report)
    expect(repo.getDeviceHealth).not.toHaveBeenCalled()
    expect(repo.upsertDeviceHealth).not.toHaveBeenCalled()
  })

  it('still writes at exactly the limit', async () => {
    vi.mocked(redis.incr).mockResolvedValue(MAX_WRITES_PER_DRIVER_PER_HOUR)
    await recordDeviceHealth(7n, report)
    expect(repo.upsertDeviceHealth).toHaveBeenCalledTimes(1)
  })

  it('writes nothing when the report changes nothing', async () => {
    await recordDeviceHealth(7n, report)
    const stored = vi.mocked(repo.upsertDeviceHealth).mock.calls[0]![1]
    vi.mocked(repo.getDeviceHealth).mockResolvedValue({ ...stored, updated_at: '2026-12-02T10:00:00.000Z' })
    vi.mocked(repo.upsertDeviceHealth).mockClear()
    await recordDeviceHealth(7n, report)
    expect(repo.upsertDeviceHealth).not.toHaveBeenCalled()
  })

  it('never throws: a Redis or database failure is swallowed', async () => {
    vi.mocked(redis.incr).mockRejectedValue(new Error('redis down'))
    await expect(recordDeviceHealth(7n, report)).resolves.toBeUndefined()
    vi.mocked(redis.incr).mockResolvedValue(1)
    vi.mocked(repo.upsertDeviceHealth).mockRejectedValue(new Error('db down'))
    await expect(recordDeviceHealth(7n, report)).resolves.toBeUndefined()
  })
})
