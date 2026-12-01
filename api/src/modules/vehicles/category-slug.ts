import { httpError } from '@/lib/errors'

// A category slug is the stable machine name of a category (auto_rickshaw, luxury_van). Spaces and hyphens both become an underscore so every
// slug has one style: the admin form used to turn spaces into hyphens, which gave "luxury-van" next to "auto_rickshaw".
// One or more lowercase words joined by single underscores, starting with a letter, 2 to 40 characters.
export const CATEGORY_SLUG_RE = /^(?=.{2,40}$)[a-z][a-z0-9]*(_[a-z0-9]+)*$/

/**
 * The built-in categories. Code reads their slugs as identifiers, so they cannot be renamed and no other category may take one:
 * `auto_rickshaw` (and the legacy `auto`) decides the ride-request radius (limits.ts) and the auto-or-cab package pricing (package-money.ts), and the
 * whole set decides the order the rider app lists them in (vehicles.repository.ts) and the pictures it shows (rider-mobile fleet.ts).
 */
export const PROTECTED_CATEGORY_SLUGS: ReadonlySet<string> = new Set(['auto_rickshaw', 'auto', 'hatchback', 'sedan', 'suv', 'luxury', 'van'])

export function normalizeCategorySlug(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
}

export function checkCategorySlug(slug: string): void {
  if (!CATEGORY_SLUG_RE.test(slug)) {
    throw httpError(422, 'Slug must start with a letter and use only lowercase letters, numbers and single underscores between words (2 to 40 characters).', 'VALIDATION_ERROR')
  }
}

/** `current` is the category's slug now (null when it is being created). Refuses to rename a built-in category or to take a built-in slug. */
export function checkCategorySlugChange(current: string | null, next: string): void {
  if (current === next) return
  if (current !== null && PROTECTED_CATEGORY_SLUGS.has(current)) {
    throw httpError(422, 'This is a built-in category. Its slug is used by pricing and dispatch rules, so it cannot be renamed.', 'VALIDATION_ERROR')
  }
  if (PROTECTED_CATEGORY_SLUGS.has(next)) {
    throw httpError(422, 'That slug is reserved for a built-in category.', 'VALIDATION_ERROR')
  }
}
