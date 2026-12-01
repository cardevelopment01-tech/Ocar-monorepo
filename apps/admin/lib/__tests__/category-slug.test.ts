import { describe, it, expect } from 'vitest'
import { normalizeCategorySlug } from '../category-slug'

// Value: protects=the form shows the same underscore slug the server saves, so "Luxury Van" is never stored as luxury-van; fails_when=spaces or hyphens stop
// becoming an underscore; why_new=the form turned spaces into hyphens; seam=none (pure); no_claim=the server's own check.
describe('normalizeCategorySlug (admin form)', () => {
  it('lowercases and turns spaces and hyphens into an underscore', () => {
    expect(normalizeCategorySlug('Luxury Van')).toBe('luxury_van')
    expect(normalizeCategorySlug('luxury-van')).toBe('luxury_van')
    expect(normalizeCategorySlug('mini  bus')).toBe('mini_bus')
  })
  it('leaves a clean slug alone', () => {
    expect(normalizeCategorySlug('auto_rickshaw')).toBe('auto_rickshaw')
  })
})

// A duplicate slug used to show only "Already exists" (or nothing at all, before the dialogs showed errors).
describe('categorySaveError', async () => {
  const { AxiosError } = await import('axios')
  const { categorySaveError } = await import('../category-slug')
  const refused = (status: number, data: Record<string, unknown>) => new AxiosError('x', String(status), undefined, undefined, { status, data, statusText: '', headers: {}, config: {} as never })

  it('says the slug is taken for a duplicate', () => {
    expect(categorySaveError(refused(409, { error: 'Already exists', code: 'DUPLICATE_ENTRY' }), 'fallback')).toMatch(/Another category already uses this slug/)
  })
  it('passes the server reason through for anything else, and falls back when there is none', () => {
    expect(categorySaveError(refused(422, { error: 'Slug must start with a letter.', code: 'VALIDATION_ERROR' }), 'fallback')).toBe('Slug must start with a letter.')
    expect(categorySaveError(new Error('boom'), 'Could not save the category.')).toBe('Could not save the category.')
  })
})
