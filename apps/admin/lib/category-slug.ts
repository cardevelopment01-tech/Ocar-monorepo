import axios from 'axios'
import { extractErrorMessage } from '@/lib/http-errors'

// Mirrors api/src/modules/vehicles/category-slug.ts (the server applies the same rules again; this is so the form shows what will be saved).
// lib/__tests__/category-slug.test.ts keeps the two copies in step.

/** While typing: lowercase, and spaces or hyphens become an underscore. Trailing underscores stay, or a second word could never be started. */
export function normalizeCategorySlug(raw: string): string {
  return raw.toLowerCase().replace(/[\s-]+/g, '_')
}

/** What is sent on save: the typed form with stray underscores removed ("Luxury Van " gives luxury_van, not luxury_van_). */
export function finalizeCategorySlug(raw: string): string {
  return normalizeCategorySlug(raw.trim()).replace(/_+/g, '_').replace(/^_+|_+$/g, '')
}

/** The built-in categories. Pricing and dispatch code reads their slugs as identifiers (auto_rickshaw sets the request radius and auto-or-cab package pricing), so they cannot be renamed. */
export const PROTECTED_CATEGORY_SLUGS: ReadonlySet<string> = new Set(['auto_rickshaw', 'auto', 'hatchback', 'sedan', 'suv', 'luxury', 'van'])

/** Why a category save failed, in words the admin can act on. The server's bare "Already exists" is almost always a slug that is taken. */
export function categorySaveError(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err) && err.response?.status === 409 && err.response.data?.code === 'DUPLICATE_ENTRY') {
    return 'Another category already uses this slug. Choose a different one.'
  }
  return extractErrorMessage(err, fallback)
}
