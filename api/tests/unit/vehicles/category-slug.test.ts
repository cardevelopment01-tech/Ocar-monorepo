import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/modules/admin/admin.repository', () => ({
  createCategory: vi.fn(async (d: unknown) => ({ id: '9', ...(d as object) })),
  updateCategory: vi.fn(async (_id: bigint, d: unknown) => ({ id: '8', ...(d as object) })),
}))

import { checkCategorySlug, normalizeCategorySlug } from '@/modules/vehicles/category-slug'
import * as adminService from '@/modules/admin/admin.service'
import * as repo from '@/modules/admin/admin.repository'

// Value: protects=every category slug has one style (auto_rickshaw, luxury_van) whatever the admin types, and nothing odd (capitals, hyphens, symbols,
// a leading digit) gets stored as a machine name; fails_when=spaces or hyphens stop becoming an underscore, or the pattern lets a bad slug through;
// why_new=the form turned spaces into hyphens, which created "luxury-van" beside "auto_rickshaw"; seam=the admin repository is mocked;
// no_claim=that the database accepts the row (the unique slug check is the database's).
describe('normalizeCategorySlug', () => {
  it('turns spaces and hyphens into one underscore and lowercases', () => {
    expect(normalizeCategorySlug('Luxury Van')).toBe('luxury_van')
    expect(normalizeCategorySlug('luxury-van')).toBe('luxury_van')
    expect(normalizeCategorySlug('  Mini   Bus  ')).toBe('mini_bus')
    expect(normalizeCategorySlug('a - b')).toBe('a_b')
  })
  it('gives an empty string for nothing', () => {
    expect(normalizeCategorySlug(undefined)).toBe('')
    expect(normalizeCategorySlug(null)).toBe('')
  })
})

describe('checkCategorySlug', () => {
  it('accepts the slugs in use and ordinary new ones', () => {
    for (const s of ['auto_rickshaw', 'hatchback', 'luxury_van', 'van', 'mini_bus_2']) expect(() => checkCategorySlug(s)).not.toThrow()
  })
  it('refuses anything else, with a message that says what is allowed', () => {
    for (const s of ['', 'a', 'Luxury', '9van', 'luxury van', 'luxury-van', 'bus!', 'x'.repeat(41)]) {
      expect(() => checkCategorySlug(s), s).toThrow(/lowercase letters, numbers and underscores/)
    }
    try { checkCategorySlug('luxury-van') } catch (e) { expect(e).toMatchObject({ httpStatus: 422, appCode: 'VALIDATION_ERROR' }) }
  })
})

describe('admin createCategory slug', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('saves an underscore slug and refuses a hyphenated one before reaching the database', async () => {
    await expect(adminService.createCategory({ slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12, is_active: true })).resolves.toBeDefined()
    await expect(adminService.createCategory({ slug: 'luxury-van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12, is_active: true })).rejects.toMatchObject({ httpStatus: 422 })
    expect(repo.createCategory).toHaveBeenCalledTimes(1)
  })
})

describe('admin updateCategory slug', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('passes a corrected slug to the repository, and refuses a bad one before it', async () => {
    await expect(adminService.updateCategory(8n, { slug: 'luxury_van' })).resolves.toBeDefined()
    expect(repo.updateCategory).toHaveBeenCalledWith(8n, { slug: 'luxury_van' })
    await expect(adminService.updateCategory(8n, { slug: 'luxury-van' })).rejects.toMatchObject({ httpStatus: 422 })
    await expect(adminService.updateCategory(8n, { slug: 'Luxury Van' })).rejects.toMatchObject({ httpStatus: 422 })
    expect(repo.updateCategory).toHaveBeenCalledTimes(1)
  })
  it('a rename that leaves the slug out does not touch it', async () => {
    await adminService.updateCategory(8n, { display_name: 'Luxury Traveller' })
    expect(repo.updateCategory).toHaveBeenCalledWith(8n, { display_name: 'Luxury Traveller' })
  })
})
