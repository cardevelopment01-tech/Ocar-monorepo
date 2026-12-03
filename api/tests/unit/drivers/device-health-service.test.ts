import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn(), expire: vi.fn(), save: vi.fn() }))
vi.mock('@/db/redis', () => ({
  client: { multi: () => ({ incr: () => ({ ttl: () => ({ exec: m.exec }) }) }), expire: m.expire },
}))
vi.mock('@/modules/drivers/device-health.repository', () => ({ saveDeviceHealth: m.save }))

import { recordDeviceHealth, MAX_REPORTS_PER_DRIVER_PER_HOUR, STORE_WAIT_MS } from '@/modules/drivers/device-health.service'
import type { DeviceHealthRow } from '@/modules/drivers/device-health'

const report = { device: { brand: 'vivo', model: 'V2648', sdk: 36, totalMemMb: 7286, appVersion: '1.5.1' } }
const replies = (count: number, ttl: number) => [[null, count], [null, ttl]]

describe('recordDeviceHealth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.exec.mockResolvedValue(replies(1, -1))
    m.expire.mockResolvedValue(1)
    m.save.mockResolvedValue(undefined)
  })

  it('starts the hourly window on the first report and saves it', async () => {
    await recordDeviceHealth(7n, report)
    expect(m.expire).toHaveBeenCalledWith('driver:devhealth:reports:7', 3600)
    expect(m.save).toHaveBeenCalledWith(7n, expect.any(Function))
  })

  it('hands the saver a merge that builds the row from the report', async () => {
    await recordDeviceHealth(7n, report)
    const merge = m.save.mock.calls[0]![1] as (prev: null) => DeviceHealthRow | null
    expect(merge(null)).toMatchObject({ brand: 'vivo', app_version: '1.5.1' })
  })

  it('leaves a running window alone', async () => {
    m.exec.mockResolvedValue(replies(5, 1800))
    await recordDeviceHealth(7n, report)
    expect(m.expire).not.toHaveBeenCalled()
  })

  it('gives a key that lost its expiry a new one, so a driver is never blocked for good', async () => {
    m.exec.mockResolvedValue(replies(40, -1))
    await recordDeviceHealth(7n, report)
    expect(m.expire).toHaveBeenCalledWith('driver:devhealth:reports:7', 3600)
  })

  it('stops past the hourly limit, without touching the database', async () => {
    m.exec.mockResolvedValue(replies(MAX_REPORTS_PER_DRIVER_PER_HOUR + 1, 1000))
    await recordDeviceHealth(7n, report)
    expect(m.save).not.toHaveBeenCalled()
  })

  it('past the limit, still keeps the process exits (and only those)', async () => {
    m.exec.mockResolvedValue(replies(MAX_REPORTS_PER_DRIVER_PER_HOUR + 1, 1000))
    const exit = { at: Date.now() - 1000, reason: 'low_memory', importance: 125 }
    await recordDeviceHealth(7n, { ...report, exits: [exit], events: [{ at: Date.now(), type: 'tracking_issue', data: { issue: 'no_signal' } }] })
    expect(m.save).toHaveBeenCalledTimes(1)
    const merge = m.save.mock.calls[0]![1] as (prev: null) => DeviceHealthRow | null
    expect(merge(null)).toMatchObject({ recent_exits: [expect.objectContaining({ reason: 'low_memory' })], last_issue: null })
  })

  it('does not make the request wait past the limit when Redis hangs', async () => {
    vi.useFakeTimers()
    try {
      m.exec.mockReturnValue(new Promise(() => undefined))
      const done = vi.fn()
      void recordDeviceHealth(7n, report).then(done)
      await vi.advanceTimersByTimeAsync(STORE_WAIT_MS - 1)
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2)
      expect(done).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still saves at exactly the limit', async () => {
    m.exec.mockResolvedValue(replies(MAX_REPORTS_PER_DRIVER_PER_HOUR, 1000))
    await recordDeviceHealth(7n, report)
    expect(m.save).toHaveBeenCalledTimes(1)
  })

  it('saves nothing when Redis returns no usable count', async () => {
    m.exec.mockResolvedValue(null)
    await recordDeviceHealth(7n, report)
    expect(m.save).not.toHaveBeenCalled()
  })

  it('never throws: a Redis or database failure is swallowed', async () => {
    m.exec.mockRejectedValue(new Error('redis down'))
    await expect(recordDeviceHealth(7n, report)).resolves.toBeUndefined()
    m.exec.mockResolvedValue(replies(1, -1))
    m.save.mockRejectedValue(new Error('db down'))
    await expect(recordDeviceHealth(7n, report)).resolves.toBeUndefined()
  })
})
