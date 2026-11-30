import { describe, it, expect } from 'vitest'
import { diagnosticsSchema } from '@/modules/drivers/drivers.validator'

const exit = { at: 1_795_000_000_000, reason: 'other', importance: 400, pssMb: 300, rssMb: 400, description: 'too many empty' }
const event = { at: 1_795_000_000_000, type: 'resume_gap', data: { awayS: 600, fixAgeS: 5, fixesKeptComing: true, note: null } }
const device = { brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, appVersion: '1.5.0' }

describe('diagnosticsSchema', () => {
  it('accepts exits only, events only, or both, and fills the missing list with []', () => {
    const a = diagnosticsSchema.parse({ device, exits: [exit, { ...exit, description: null }] })
    expect(a.events).toEqual([])
    const b = diagnosticsSchema.parse({ device, events: [event] })
    expect(b.exits).toEqual([])
    expect(diagnosticsSchema.safeParse({ device, exits: [exit], events: [event] }).success).toBe(true)
  })
  it('accepts the pinger_stopped event the native pinger reports', () => {
    const stopped = { at: 1_795_000_000_000, type: 'pinger_stopped', data: { reason: 'BACKOFF_TIMEOUT' } }
    expect(diagnosticsSchema.safeParse({ device, events: [stopped] }).success).toBe(true)
  })
  it('refuses a report with nothing in it', () => {
    expect(diagnosticsSchema.safeParse({ device }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, exits: [], events: [] }).success).toBe(false)
  })
  it('refuses too many items, unknown event types, and oversized or wrongly typed fields', () => {
    expect(diagnosticsSchema.safeParse({ device, exits: Array(21).fill(exit) }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, events: Array(11).fill(event) }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, events: [{ ...event, type: 'anything' }] }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, events: [{ ...event, data: { a: 'x'.repeat(61) } }] }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, events: [{ ...event, data: { a: { nested: 1 } } }] }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, events: [{ ...event, data: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])) }] }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device: { ...device, model: 'x'.repeat(61) }, exits: [exit] }).success).toBe(false)
    expect(diagnosticsSchema.safeParse({ device, exits: [{ ...exit, importance: '400' }] }).success).toBe(false)
  })
})
