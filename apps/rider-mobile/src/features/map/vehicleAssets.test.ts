import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { vehicleKindOf } from './vehicleKind'

// Value: protects=every vehicle category has its own picture on the booking cards and the home fleet (the Luxury Van, an Urbania-class tourer, and the Van, a
// Tempo Traveller, each have their own, and neither is the Luxury SUV's), with the right size and a transparent background so they sit on the cards like the
// others; fails_when=a picture file is missing or the wrong size, two categories share one picture, or a slug is left out of the picture lookup or the fleet
// copy (it would silently show a sedan or the generic icon); why_new=the Luxury Van category and the new Van picture; seam=reads the files and the two lookup
// files as text (the components that import them need React Native and are not run here); no_claim=how a picture looks.
const root = resolve(__dirname, '../../../../..')
const CARD = (slug: string) => resolve(root, `packages/mobile-shared/src/assets/vehicles/${slug}.webp`)
const TILE = (slug: string) => resolve(root, `apps/rider-mobile/assets/home/fleet-${slug}.webp`)
const SLUGS = ['hatchback', 'sedan', 'suv', 'luxury', 'van', 'luxury_van', 'auto_rickshaw']

/** Width, height and alpha flag of a WebP file, read from its header (VP8X for a file with transparency). */
function webpInfo(path: string): { w: number; h: number; alpha: boolean } {
  const b = readFileSync(path)
  expect(b.toString('ascii', 0, 4)).toBe('RIFF')
  expect(b.toString('ascii', 8, 12)).toBe('WEBP')
  expect(b.toString('ascii', 12, 16), `${path} should be an extended WebP (carries transparency)`).toBe('VP8X')
  return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3), alpha: (b[20]! & 0x10) !== 0 }
}
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

describe('vehicle pictures', () => {
  it.each(SLUGS)('%s: the booking card picture is 640x400 with a transparent background', (slug) => {
    expect(webpInfo(CARD(slug))).toEqual({ w: 640, h: 400, alpha: true })
  })

  it.each(['van', 'luxury_van'])('%s: the home fleet tile is 256x192 with a transparent background', (slug) => {
    expect(webpInfo(TILE(slug))).toEqual({ w: 256, h: 192, alpha: true })
  })

  it('no two categories share a picture (the Luxury Van is not the Luxury SUV and not the Van)', () => {
    const cards = SLUGS.map((s) => sha(CARD(s)))
    expect(new Set(cards).size).toBe(SLUGS.length)
    const tiles = ['van', 'luxury', 'luxury_van', 'suv'].map((s) => sha(TILE(s)))
    expect(new Set(tiles).size).toBe(4)
  })

  it('luxury_van is in the picture lookup, the home fleet copy and the map kinds', () => {
    const icon = readFileSync(resolve(root, 'packages/mobile-shared/src/ui/VehicleIcon.tsx'), 'utf8')
    const fleet = readFileSync(resolve(root, 'apps/rider-mobile/src/features/home/fleet.ts'), 'utf8')
    expect(icon).toMatch(/luxury_van:\s*luxuryVanImg/)
    expect(icon).toContain("assets/vehicles/luxury_van.webp")
    expect(fleet).toMatch(/luxury_van:\s*\{[^}]*image:\s*luxuryVanImg/)
    expect(fleet).toContain("assets/home/fleet-luxury_van.webp")
    expect(vehicleKindOf('luxury_van')).toBe('luxury_van')
  })
})
