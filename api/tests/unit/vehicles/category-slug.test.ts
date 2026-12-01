import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/modules/admin/admin.repository', () => ({
  createCategory: vi.fn(async (d: unknown) => ({ id: '9', ...(d as object) })),
  updateCategory: vi.fn(async (_id: bigint, d: unknown) => ({ id: '8', ...(d as object) })),
  getCategorySlug: vi.fn(),
}))

import { checkCategorySlug, checkCategorySlugChange, normalizeCategorySlug, PROTECTED_CATEGORY_SLUGS } from '@/modules/vehicles/category-slug'
import * as adminService from '@/modules/admin/admin.service'
import * as repo from '@/modules/admin/admin.repository'

// Value: protects=every category slug has one style (auto_rickshaw, luxury_van) whatever the admin types, nothing odd gets stored as a machine name, and the
// built-in categories whose slugs code reads as identifiers (auto_rickshaw decides the ride-request radius and the package pricing) can never be renamed
// or taken; fails_when=spaces or hyphens stop becoming one underscore, the pattern lets a bad slug through, or the protection is dropped;
// why_new=the form turned spaces into hyphens ("luxury-van"), and slugs became editable; seam=the admin repository is mocked, so the real SQL and the unique
// check are not run here (see admin/category-repository.test.ts for the SQL); no_claim=that the database accepts the row.
describe('normalizeCategorySlug', () => {
  it('turns spaces and hyphens into one underscore and lowercases', () => {
    expect(normalizeCategorySlug('Luxury Van')).toBe('luxury_van')
    expect(normalizeCategorySlug('luxury-van')).toBe('luxury_van')
    expect(normalizeCategorySlug('  Mini   Bus  ')).toBe('mini_bus')
    expect(normalizeCategorySlug('a - b')).toBe('a_b')
  })
  it('drops stray and doubled underscores so a typo does not become part of the name', () => {
    expect(normalizeCategorySlug('Luxury Van ')).toBe('luxury_van')
    expect(normalizeCategorySlug('_van_')).toBe('van')
    expect(normalizeCategorySlug('a__b')).toBe('a_b')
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
    for (const s of ['', 'a', 'Luxury', '9van', 'luxury van', 'luxury-van', 'bus!', 'x'.repeat(41), 'van_', '_van', 'a__b']) {
      expect(() => checkCategorySlug(s), s).toThrow(/lowercase letters, numbers and single underscores/)
    }
    try { checkCategorySlug('luxury-van') } catch (e) { expect(e).toMatchObject({ httpStatus: 422, appCode: 'VALIDATION_ERROR' }) }
  })
  it('a normalised slug always passes (what the form sends is never refused for its shape)', () => {
    for (const raw of ['Luxury Van', 'luxury-van', ' Mini  Bus ', 'tempo traveller 12']) expect(() => checkCategorySlug(normalizeCategorySlug(raw)), raw).not.toThrow()
  })
})

describe('checkCategorySlugChange', () => {
  it('lets an ordinary category be corrected', () => { expect(() => checkCategorySlugChange('luxury-van', 'luxury_van')).not.toThrow() })
  it('refuses to rename a built-in category, whichever one', () => {
    for (const s of PROTECTED_CATEGORY_SLUGS) expect(() => checkCategorySlugChange(s, 'renamed_one'), s).toThrow(/built-in category.*cannot be renamed/)
    expect([...PROTECTED_CATEGORY_SLUGS]).toEqual(expect.arrayContaining(['auto_rickshaw', 'hatchback', 'sedan', 'suv', 'luxury', 'van']))
  })
  it('refuses to give another category a built-in slug, on rename or on create', () => {
    expect(() => checkCategorySlugChange('luxury-van', 'auto_rickshaw')).toThrow(/reserved/)
    expect(() => checkCategorySlugChange(null, 'sedan')).toThrow(/reserved/)
  })
  it('saving a built-in category with its own slug is not a rename', () => { expect(() => checkCategorySlugChange('van', 'van')).not.toThrow() })
})

describe('admin createCategory slug', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('saves an underscore slug and refuses a hyphenated or reserved one before reaching the database', async () => {
    await expect(adminService.createCategory({ slug: 'luxury_van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12, is_active: true })).resolves.toBeDefined()
    await expect(adminService.createCategory({ slug: 'luxury-van', display_name: 'Luxury Van', max_passengers: 16, luggage_capacity: 12, is_active: true })).rejects.toMatchObject({ httpStatus: 422 })
    await expect(adminService.createCategory({ slug: 'auto', display_name: 'Auto', max_passengers: 3, luggage_capacity: 1, is_active: true })).rejects.toMatchObject({ httpStatus: 422 })
    expect(repo.createCategory).toHaveBeenCalledTimes(1)
  })
})

describe('admin updateCategory slug', () => {
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(repo.getCategorySlug).mockResolvedValue('luxury-van') })
  it('passes a corrected slug to the repository, and refuses a bad one before it', async () => {
    await expect(adminService.updateCategory(8n, { slug: 'luxury_van' })).resolves.toBeDefined()
    expect(repo.updateCategory).toHaveBeenCalledWith(8n, { slug: 'luxury_van' })
    await expect(adminService.updateCategory(8n, { slug: 'luxury-van ' })).rejects.toMatchObject({ httpStatus: 422 })
    await expect(adminService.updateCategory(8n, { slug: 'Luxury Van' })).rejects.toMatchObject({ httpStatus: 422 })
    expect(repo.updateCategory).toHaveBeenCalledTimes(1)
  })
  it('refuses to rename a built-in category (auto_rickshaw keeps its radius and package pricing)', async () => {
    vi.mocked(repo.getCategorySlug).mockResolvedValue('auto_rickshaw')
    await expect(adminService.updateCategory(7n, { slug: 'auto_rick' })).rejects.toMatchObject({ httpStatus: 422 })
    expect(repo.updateCategory).not.toHaveBeenCalled()
  })
  it('answers not found for a category that does not exist', async () => {
    vi.mocked(repo.getCategorySlug).mockResolvedValue(null)
    await expect(adminService.updateCategory(99n, { slug: 'some_slug' })).rejects.toMatchObject({ httpStatus: 404 })
  })
  it('a rename that leaves the slug out does not look the slug up or touch it', async () => {
    await adminService.updateCategory(8n, { display_name: 'Luxury Traveller' })
    expect(repo.getCategorySlug).not.toHaveBeenCalled()
    expect(repo.updateCategory).toHaveBeenCalledWith(8n, { display_name: 'Luxury Traveller' })
  })
})
