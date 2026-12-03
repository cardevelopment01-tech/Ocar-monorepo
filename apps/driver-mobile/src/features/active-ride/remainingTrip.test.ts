import { describe, it, expect } from 'vitest'
import { formatRemaining, scaledEtaMin } from './remainingTrip'

describe('formatRemaining', () => {
  it('shows metres under a kilometre, rounded to 10 m', () => expect(formatRemaining(847, null, false)).toBe('850 m'))
  it('shows kilometres with one decimal', () => expect(formatRemaining(3240, 9, false)).toBe('3.2 km · 9 min'))
  it('marks a straight-line fallback with a tilde and gives no ETA', () => expect(formatRemaining(2000, null, true)).toBe('~2.0 km'))
  it('says Arriving when nearly there', () => expect(formatRemaining(12, 1, false)).toBe('Arriving'))
})

describe('scaledEtaMin', () => {
  it('scales the fetched ETA by the share of route left', () => expect(scaledEtaMin(20, 2500, 10000)).toBe(5))
  it('never reads below 1 minute while distance remains', () => expect(scaledEtaMin(10, 100, 10000)).toBe(1))
  it('never exceeds the fetched ETA, even if the vehicle drifted beyond the original length', () => expect(scaledEtaMin(10, 12000, 10000)).toBe(10))
  it('copes with a zero-length route', () => expect(scaledEtaMin(4, 0, 0)).toBe(4))
})
