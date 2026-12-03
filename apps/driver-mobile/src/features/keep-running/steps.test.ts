import { describe, it, expect } from 'vitest'
import { keepRunningGuide } from './steps'

describe('keepRunningGuide', () => {
  it('gives every phone the battery step first', () => {
    for (const brand of ['Xiaomi', 'samsung', 'Google', null, undefined, '']) {
      expect(keepRunningGuide(brand).steps[0]).toContain('Unrestricted')
    }
  })
  it('adds the Autostart step for Xiaomi family brands, any case', () => {
    for (const brand of ['Xiaomi', 'REDMI', 'POCO']) {
      const g = keepRunningGuide(brand)
      expect(g.title).toContain('Xiaomi')
      expect(g.steps.join(' ')).toContain('Autostart')
    }
  })
  it('adds the Autostart step for vivo and iQOO phones too (DontKillMyApp lists it for vivo)', () => {
    for (const brand of ['vivo', 'iQOO']) expect(keepRunningGuide(brand).steps.join(' ')).toContain('Autostart')
  })
  it('knows Oppo, Vivo, Samsung and Huawei families', () => {
    expect(keepRunningGuide('realme').title).toContain('Oppo')
    expect(keepRunningGuide('iQOO').title).toContain('Vivo')
    expect(keepRunningGuide('samsung').steps.join(' ')).toContain('Never sleeping apps')
    expect(keepRunningGuide('HONOR').title).toContain('Huawei')
  })
  it('tells Xiaomi, Oppo family and Vivo phones to lock the Ocar card in recent apps, and nobody else', () => {
    for (const brand of ['Xiaomi', 'POCO', 'realme', 'OnePlus', 'vivo', 'iQOO']) expect(keepRunningGuide(brand).steps.join(' ')).toContain('Lock Ocar in recent apps')
    for (const brand of ['samsung', 'HONOR', 'Google', null]) expect(keepRunningGuide(brand).steps.join(' ')).not.toContain('Lock Ocar in recent apps')
  })
  it('an unknown or missing brand gets just the common step', () => {
    expect(keepRunningGuide('Google')).toEqual({ title: 'Your phone', steps: [expect.stringContaining('Unrestricted')] })
    expect(keepRunningGuide(null).steps).toHaveLength(1)
  })
})
