import { describe, it, expect } from 'vitest'
import { processExitsSchema } from '@/modules/drivers/drivers.validator'

const exit = { at: 1_795_000_000_000, reason: 'other', importance: 400, pssMb: 300, rssMb: 400, description: 'too many empty' }
const device = { brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, appVersion: '1.5.0' }

describe('processExitsSchema', () => {
  it('accepts a normal report', () => {
    expect(processExitsSchema.safeParse({ device, exits: [exit, { ...exit, description: null }] }).success).toBe(true)
  })
  it('refuses an empty list, more than 20 exits, and oversized or wrongly typed fields', () => {
    expect(processExitsSchema.safeParse({ device, exits: [] }).success).toBe(false)
    expect(processExitsSchema.safeParse({ device, exits: Array(21).fill(exit) }).success).toBe(false)
    expect(processExitsSchema.safeParse({ device: { ...device, model: 'x'.repeat(61) }, exits: [exit] }).success).toBe(false)
    expect(processExitsSchema.safeParse({ device, exits: [{ ...exit, description: 'x'.repeat(121) }] }).success).toBe(false)
    expect(processExitsSchema.safeParse({ device, exits: [{ ...exit, importance: '400' }] }).success).toBe(false)
  })
})
