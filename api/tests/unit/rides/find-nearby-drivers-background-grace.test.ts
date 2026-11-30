import { describe, it, expect, vi, beforeEach } from 'vitest'

const poolQuery = vi.fn()
const grace = vi.fn()
vi.mock('@/db/client', () => ({ pool: { query: (...args: unknown[]) => poolQuery(...args) } }))
vi.mock('@/lib/system-config', () => ({ getConfigValue: (...a: unknown[]) => grace(...a) }))

import { findNearbyDrivers } from '@/modules/rides/rides.repository'
import { BACKGROUND_MATCH_GRACE_SECONDS } from '@/constants/limits'

const run = async () => {
  await findNearbyDrivers({ lat: 20.29, lng: 85.82, categoryIds: [BigInt(2)], minWalletBalance: 500 })
  return poolQuery.mock.calls[0] as [string, unknown[]]
}

describe('findNearbyDrivers — recently-backgrounded driver grace window', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    poolQuery.mockResolvedValue({ rows: [] })
    grace.mockImplementation(async (_k: string, fallback: string) => fallback)
  })

  it('admits is_available=false rows within the grace window, gated on ds.status = online', async () => {
    const [sql, params] = await run()
    expect(sql).toContain('dls.is_available = true')
    expect(sql).toContain("dls.is_available = false AND dls.updated_at > now() - ($7 || ' seconds')::interval")
    expect(sql).toContain("ds.status = 'online'")
    expect(params).toContain(BACKGROUND_MATCH_GRACE_SECONDS)
  })

  it('uses the driver_match_grace_seconds setting, clamped to 60-900, falling back to the old 60 s', async () => {
    grace.mockResolvedValue('300')
    expect((await run())[1]).toContain(300)
    vi.clearAllMocks(); poolQuery.mockResolvedValue({ rows: [] })
    grace.mockResolvedValue('5000')
    expect((await run())[1]).toContain(900)
    vi.clearAllMocks(); poolQuery.mockResolvedValue({ rows: [] })
    grace.mockResolvedValue('10')
    expect((await run())[1]).toContain(60)
    vi.clearAllMocks(); poolQuery.mockResolvedValue({ rows: [] })
    grace.mockRejectedValue(new Error('redis down'))
    expect((await run())[1]).toContain(60)
  })

  it('lists live drivers before paused ones so a longer grace cannot crowd them out of the limit', async () => {
    const [sql] = await run()
    expect(sql).toContain('ORDER BY dls.is_available DESC, distance_metres ASC')
  })
})
