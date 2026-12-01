import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/db/client', () => ({ pool: { query: vi.fn() } }))
vi.mock('@/db/redis', () => ({
  getJSON: vi.fn().mockResolvedValue(null),
  withTimeout: <T,>(p: Promise<T>) => p,
  setWithTTL: vi.fn().mockResolvedValue(undefined),
  client: { del: vi.fn().mockResolvedValue(1), get: vi.fn(), set: vi.fn() },
}))

import { pool } from '@/db/client'
import { getCategorySlug, updateCategory } from '@/modules/admin/admin.repository'

const sqlOf = (i = 0) => String(vi.mocked(pool.query).mock.calls[i]![0])
const paramsOf = (i = 0) => vi.mocked(pool.query).mock.calls[i]![1] as unknown[]

// Value: protects=a slug the admin saves is really written (an earlier version of this change passed the slug down to a repository that ignored it, so the
// admin saw "saved" and the old slug came back); fails_when=the slug branch is removed from the UPDATE, or a slug-only change stops counting as a change;
// why_new=slugs became editable; seam=the database is mocked, so the unique check itself is the database's; no_claim=constraint behaviour.
describe('admin category repository: slug', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(pool.query).mockResolvedValue({ rows: [{ id: 8, slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12, is_active: true, created_at: 'x' }], rowCount: 1 } as never)
  })

  it('writes the new slug, and only the slug when that is all that changed', async () => {
    const out = await updateCategory(8n, { slug: 'luxury_van' })
    expect(sqlOf()).toMatch(/UPDATE vehicle_categories SET slug = \$1 WHERE id = \$2/)
    expect(paramsOf()).toEqual(['luxury_van', 8n])
    expect(out).toMatchObject({ id: '8', slug: 'luxury_van' })
  })

  it('writes the slug together with the other fields, each with its own parameter', async () => {
    await updateCategory(8n, { slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 16 })
    expect(sqlOf()).toMatch(/slug = \$1, display_name = \$2, max_passengers = \$3 WHERE id = \$4/)
    expect(paramsOf()).toEqual(['luxury_van', 'Luxury Van', 16, 8n])
  })

  it('does not write a slug that was not sent', async () => {
    await updateCategory(8n, { display_name: 'Luxury Traveller' })
    expect(sqlOf()).not.toMatch(/slug\s*=/)
  })

  it('reads a category slug, and says null for a category that is not there', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [{ slug: 'van' }], rowCount: 1 } as never)
    await expect(getCategorySlug(5n)).resolves.toBe('van')
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [], rowCount: 0 } as never)
    await expect(getCategorySlug(99n)).resolves.toBeNull()
  })
})
