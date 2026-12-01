// Which vehicle categories the pricing screens show, and in what order. The screens used to loop over a fixed list of six slugs, so a category an admin
// added later (e.g. Luxury Van) could have a rate card or rental package saved and never see it; and the "create" dialogs offered only categories that
// already had pricing, so a new category could not get its first one. Known slugs keep their familiar order; any other slug follows, A to Z.
export const KNOWN_CATEGORY_ORDER = ['hatchback', 'sedan', 'suv', 'luxury', 'van', 'auto_rickshaw']

export function orderCategorySlugs(present: Iterable<string>): string[] {
  const set = new Set(present)
  const known = KNOWN_CATEGORY_ORDER.filter((s) => set.has(s))
  const extra = [...set].filter((s) => !KNOWN_CATEGORY_ORDER.includes(s)).sort()
  return [...known, ...extra]
}

export type CategoryChoice = { id: number; slug: string; display_name: string }

/**
 * The categories a "create" dialog offers: every active category, plus any category that already has pricing (even if it was switched off since, so
 * its existing cards stay editable). One entry per category, in the order above.
 */
export function categoryChoices(
  all: { id: string | number; slug: string; display_name: string; is_active: boolean }[],
  withPricing: CategoryChoice[],
): CategoryChoice[] {
  const bySlug = new Map<string, CategoryChoice>()
  for (const c of all) if (c.is_active) bySlug.set(c.slug, { id: Number(c.id), slug: c.slug, display_name: c.display_name })
  for (const c of withPricing) if (!bySlug.has(c.slug)) bySlug.set(c.slug, c)
  return orderCategorySlugs(bySlug.keys()).map((s) => bySlug.get(s)!)
}
