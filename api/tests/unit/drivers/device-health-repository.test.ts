import { describe, it, expect, vi, beforeEach } from 'vitest'

const m = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }))
vi.mock('@/db/client', () => ({ pool: { query: vi.fn(), connect: vi.fn(async () => ({ query: m.query, release: m.release })) } }))

import { saveDeviceHealth } from '@/modules/drivers/device-health.repository'
import type { DeviceHealthRow } from '@/modules/drivers/device-health'

// Value: protects=two reports from one phone cannot overwrite each other: the read, the merge and the write run under one per-driver lock in
// one transaction, and a failure rolls back and gives the connection back; fails_when=the lock is dropped, the read moves outside the
// transaction, or the connection is leaked after an error; why_new=a review found a lost-update race in the read-then-write version;
// seam=none (the connection is a recording fake, so no real lock is exercised); no_claim=that Postgres serialises concurrent writers (it does,
// by definition of the advisory lock).

const row = { app_version: '1.5.1', recent_exits: [] } as unknown as DeviceHealthRow
const sql = () => m.query.mock.calls.map((c) => String(c[0]).trim().split(/\s+/).slice(0, 3).join(' '))

describe('saveDeviceHealth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.query.mockResolvedValue({ rows: [] })
  })

  it('locks the driver, reads, writes and commits, in that order, on one connection', async () => {
    await saveDeviceHealth(7n, () => row)
    expect(sql()).toEqual(['BEGIN', 'SET LOCAL lock_timeout', 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', 'SELECT app_version, brand,', 'INSERT INTO driver_device_health', 'COMMIT'])
    expect(m.query.mock.calls[2]![1]).toEqual(['driver_device_health:7'])
    expect(m.release).toHaveBeenCalledTimes(1)
  })

  it('writes nothing when the merge says nothing changed', async () => {
    await saveDeviceHealth(7n, () => null)
    expect(sql()).not.toContain('INSERT INTO driver_device_health')
    expect(sql().at(-1)).toBe('COMMIT')
  })

  it('passes the stored row to the merge, with its timestamps as ISO strings', async () => {
    m.query.mockImplementation(async (q: string) => String(q).includes('FROM driver_device_health')
      ? { rows: [{ app_version: '1.5.0', snapshot_at: new Date('2026-12-02T10:00:00Z'), last_issue_at: null, pinger_stopped_at: null, recent_exits: [], updated_at: new Date('2026-12-02T10:01:00Z') }] }
      : { rows: [] })
    const merge = vi.fn(() => null)
    await saveDeviceHealth(7n, merge)
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ app_version: '1.5.0', snapshot_at: '2026-12-02T10:00:00.000Z', last_issue_at: null }))
  })

  it('rolls back, releases the connection and rethrows when a step fails', async () => {
    m.query.mockImplementation(async (q: string) => { if (String(q).includes('INSERT')) throw new Error('db down'); return { rows: [] } })
    await expect(saveDeviceHealth(7n, () => row)).rejects.toThrow('db down')
    expect(sql()).toContain('ROLLBACK')
    expect(sql()).not.toContain('COMMIT')
    expect(m.release).toHaveBeenCalledTimes(1)
  })
})
