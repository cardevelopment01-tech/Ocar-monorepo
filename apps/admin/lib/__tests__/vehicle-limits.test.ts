import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CATEGORY_LUGGAGE_MAX, CATEGORY_SEATS_MAX } from '../vehicle-limits'

// Value: protects=the admin category form never offers a number the server refuses, nor stops below what it accepts; fails_when=either side of the pair is
// changed without the other; why_new=the form carried its own hard-coded limits; seam=reads the API constants file as text; no_claim=the server's own checks.
describe('vehicle category limits', () => {
  it('match the API constants the driver vehicle step and the admin save use', () => {
    const api = readFileSync(resolve(__dirname, '../../../../api/src/constants/limits.ts'), 'utf8')
    expect(Number(/VEHICLE_SEATS_MAX\s*=\s*(\d+)/.exec(api)?.[1])).toBe(CATEGORY_SEATS_MAX)
    expect(Number(/VEHICLE_LUGGAGE_MAX\s*=\s*(\d+)/.exec(api)?.[1])).toBe(CATEGORY_LUGGAGE_MAX)
  })
})
