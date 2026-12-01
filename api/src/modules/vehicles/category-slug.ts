import { httpError } from '@/lib/errors'

// A category slug is the stable machine name of a category (auto_rickshaw, luxury_van). Spaces and hyphens both become an underscore so every
// slug has one style: the admin form used to turn spaces into hyphens, which gave "luxury-van" next to "auto_rickshaw".
export const CATEGORY_SLUG_RE = /^[a-z][a-z0-9_]{1,39}$/

export function normalizeCategorySlug(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_')
}

export function checkCategorySlug(slug: string): void {
  if (!CATEGORY_SLUG_RE.test(slug)) {
    throw httpError(422, 'Slug must start with a letter and use only lowercase letters, numbers and underscores (2 to 40 characters).', 'VALIDATION_ERROR')
  }
}
