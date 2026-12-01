import { describe, it, expect } from 'vitest'
import { categoryChoices, orderCategorySlugs } from '../rate-card-categories'

// Value: protects=a category the admin adds later (Luxury Van) is offered when creating its first rate card or rental package and is shown once it has
// some, instead of being invisible; fails_when=the fixed slug list comes back, an inactive category is offered, or a category that already has pricing
// drops out of the list; why_new=the pricing screens looped over six hard-coded slugs; seam=none (pure); no_claim=the screens' layout.
const cat = (id: number, slug: string, is_active = true) => ({ id: String(id), slug, display_name: slug.toUpperCase(), is_active })

describe('orderCategorySlugs', () => {
  it('keeps the familiar order for known slugs and puts new ones after, A to Z', () => {
    expect(orderCategorySlugs(['van', 'luxury_van', 'hatchback', 'auto_rickshaw', 'bus', 'suv'])).toEqual(['hatchback', 'suv', 'van', 'auto_rickshaw', 'bus', 'luxury_van'])
  })
  it('lists only what is present, and nothing twice', () => {
    expect(orderCategorySlugs(['sedan', 'sedan'])).toEqual(['sedan'])
    expect(orderCategorySlugs([])).toEqual([])
  })
})

describe('categoryChoices', () => {
  it('offers a brand-new category that has no pricing yet', () => {
    const all = [cat(2, 'sedan'), cat(8, 'luxury_van')]
    const choices = categoryChoices(all, [{ id: 2, slug: 'sedan', display_name: 'SEDAN' }])
    expect(choices.map((c) => c.slug)).toEqual(['sedan', 'luxury_van'])
    expect(choices.find((c) => c.slug === 'luxury_van')).toEqual({ id: 8, slug: 'luxury_van', display_name: 'LUXURY_VAN' })
  })
  it('does not offer an inactive category with no pricing, but keeps one that already has pricing', () => {
    const all = [cat(2, 'sedan'), cat(9, 'retired', false), cat(3, 'suv', false)]
    const choices = categoryChoices(all, [{ id: 3, slug: 'suv', display_name: 'SUV' }])
    expect(choices.map((c) => c.slug)).toEqual(['sedan', 'suv'])
  })
  it('works when the category list could not be loaded: it falls back to the categories that already have pricing', () => {
    expect(categoryChoices([], [{ id: 1, slug: 'hatchback', display_name: 'Hatchback' }])).toHaveLength(1)
  })
})
