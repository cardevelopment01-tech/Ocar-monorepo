import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { AxiosError } from 'axios'
import { categorySaveError, finalizeCategorySlug, normalizeCategorySlug, PROTECTED_CATEGORY_SLUGS } from '../category-slug'

// Value: protects=the form shows the same underscore slug the server saves, so "Luxury Van" is never stored as luxury-van; a built-in category's slug is
// locked in the form for the same list the server refuses to rename; fails_when=spaces or hyphens stop becoming an underscore, the typed and saved forms
// drift from the server's, or the two protected lists differ; why_new=the form turned spaces into hyphens and slugs became editable;
// seam=reads the server file as text for the protected list; no_claim=the server's own checks.
describe('normalizeCategorySlug (while typing)', () => {
  it('lowercases and turns spaces and hyphens into an underscore', () => {
    expect(normalizeCategorySlug('Luxury Van')).toBe('luxury_van')
    expect(normalizeCategorySlug('luxury-van')).toBe('luxury_van')
    expect(normalizeCategorySlug('mini  bus')).toBe('mini_bus')
  })
  it('keeps a trailing underscore so a second word can still be started', () => {
    expect(normalizeCategorySlug('luxury ')).toBe('luxury_')
  })
  it('leaves a clean slug alone', () => {
    expect(normalizeCategorySlug('auto_rickshaw')).toBe('auto_rickshaw')
  })
})

describe('finalizeCategorySlug (what is sent)', () => {
  // The same cases and answers as the server test (api/tests/unit/vehicles/category-slug.test.ts): the two must agree.
  it('matches what the server makes of the same input', () => {
    const cases: Record<string, string> = {
      'Luxury Van': 'luxury_van', 'luxury-van': 'luxury_van', '  Mini   Bus  ': 'mini_bus', 'a - b': 'a_b',
      'Luxury Van ': 'luxury_van', '_van_': 'van', 'a__b': 'a_b',
    }
    for (const [raw, want] of Object.entries(cases)) expect(finalizeCategorySlug(raw), raw).toBe(want)
  })
})

describe('protected slugs', () => {
  it('are the same built-in list the server refuses to rename', () => {
    const api = readFileSync(resolve(__dirname, '../../../../api/src/modules/vehicles/category-slug.ts'), 'utf8')
    const block = /PROTECTED_CATEGORY_SLUGS[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(api)?.[1] ?? ''
    const server = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()
    expect([...PROTECTED_CATEGORY_SLUGS].sort()).toEqual(server)
    expect(server.length).toBeGreaterThanOrEqual(6)
  })
})

// A duplicate slug used to show only "Already exists" (or nothing at all, before the dialogs showed errors).
describe('categorySaveError', () => {
  const refused = (status: number, data: Record<string, unknown>) => new AxiosError('x', String(status), undefined, undefined, { status, data, statusText: '', headers: {}, config: {} as never })

  it('says the slug is taken for a duplicate', () => {
    expect(categorySaveError(refused(409, { error: 'Already exists', code: 'DUPLICATE_ENTRY' }), 'fallback')).toMatch(/Another category already uses this slug/)
  })
  it('passes the server reason through for anything else, and falls back when there is none', () => {
    expect(categorySaveError(refused(422, { error: 'Slug must start with a letter.', code: 'VALIDATION_ERROR' }), 'fallback')).toBe('Slug must start with a letter.')
    expect(categorySaveError(new Error('boom'), 'Could not save the category.')).toBe('Could not save the category.')
  })
})
