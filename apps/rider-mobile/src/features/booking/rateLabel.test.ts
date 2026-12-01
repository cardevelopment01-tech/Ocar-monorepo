import { describe, expect, it } from 'vitest'
import { extraRateLabel } from './rateLabel'

describe('extra rate label on the rental screen', () => {
  it('keeps paise, so the rider sees the rate the admin set and the server charges', () => {
    expect(extraRateLabel({ extraPerKm: 9.5, extraPerMin: 1.8 })).toBe('₹9.50/km · ₹1.80/min')
    expect(extraRateLabel({ extraPerKm: '9.50', extraPerMin: '1.80' })).toBe('₹9.50/km · ₹1.80/min')
  })
  it('whole rupees stay whole', () => {
    expect(extraRateLabel({ extraPerKm: 10, extraPerMin: 2 })).toBe('₹10/km · ₹2/min')
  })
})
