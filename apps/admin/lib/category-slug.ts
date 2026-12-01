import axios from 'axios'
import { extractErrorMessage } from '@/lib/http-errors'

// Mirrors normalizeCategorySlug in api/src/modules/vehicles/category-slug.ts (the server applies it again, so this is only so the form shows what will be saved).
// Spaces and hyphens become an underscore: every category slug has one style (auto_rickshaw, luxury_van), and "luxury-van" was the odd one out.
export function normalizeCategorySlug(raw: string): string {
  return raw.toLowerCase().replace(/[\s-]+/g, '_')
}

/** Why a category save failed, in words the admin can act on. The server's bare "Already exists" is almost always a slug that is taken. */
export function categorySaveError(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err) && err.response?.status === 409 && err.response.data?.code === 'DUPLICATE_ENTRY') {
    return 'Another category already uses this slug. Choose a different one.'
  }
  return extractErrorMessage(err, fallback)
}
