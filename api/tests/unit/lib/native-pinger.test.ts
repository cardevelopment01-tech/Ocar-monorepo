import { describe, it, expect } from 'vitest'
import { isInPingCohort, type PingerSettings } from '@/lib/native-pinger'

const base: PingerSettings = { enabled: true, minVersion: '1.6.0', percent: 50, brandsOff: ['xiaomi'], forceIds: [], denyIds: [] }
const inC = (s: Partial<PingerSettings>, id: string | bigint, v: string | null = '1.6.0', b: string | null = null) =>
  isInPingCohort({ ...base, ...s }, id, v, b)

describe('isInPingCohort', () => {
  it('is off for everyone when the master switch is off, even a forced driver', () => {
    expect(inC({ enabled: false, forceIds: ['7'] }, '7')).toBe(false)
  })
  it('uses driverId mod 100 < percent', () => {
    expect(inC({ percent: 50 }, '49')).toBe(true)
    expect(inC({ percent: 50 }, '50')).toBe(false)
    expect(inC({ percent: 50 }, 149n)).toBe(true)
    expect(inC({ percent: 0 }, '0')).toBe(false)
    expect(inC({ percent: 100 }, '99')).toBe(true)
  })
  it('requires the minimum app version; unknown or malformed version is out', () => {
    expect(inC({}, '1', '1.5.9')).toBe(false)
    expect(inC({}, '1', '1.6.0')).toBe(true)
    expect(inC({}, '1', '2.0.0')).toBe(true)
    expect(inC({}, '1', null)).toBe(false)
    expect(inC({}, '1', 'v1')).toBe(false)
  })
  it('keeps listed brands off, case-insensitively; unknown brand is not excluded', () => {
    expect(inC({}, '1', '1.6.0', 'Xiaomi')).toBe(false)
    expect(inC({}, '1', '1.6.0', 'samsung')).toBe(true)
    expect(inC({}, '1', '1.6.0', null)).toBe(true)
  })
  it('force beats the percent, version and brand rules', () => {
    expect(inC({ forceIds: ['99'], percent: 0 }, '99', '1.0.0', 'xiaomi')).toBe(true)
  })
  it('deny beats force and everything else', () => {
    expect(inC({ forceIds: ['5'], denyIds: ['5'] }, '5')).toBe(false)
    expect(inC({ denyIds: ['5'] }, '5')).toBe(false)
  })
})
