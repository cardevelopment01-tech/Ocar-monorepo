import { describe, it, expect } from 'vitest'
import { allowEvent, deviceOf, healthEvent, resumeGapData, trackingIssueData, type NativeHealth } from './healthEvent'

const health: NativeHealth = { brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, batteryOptimizationsIgnored: false, standbyBucket: 30, backgroundRestricted: false, pssMb: 370, trimCount: 2 }

describe('healthEvent', () => {
  it('keeps the health figures the phone gave, leaves out the ones it did not, and adds the caller\'s own', () => {
    const e = healthEvent('start_snapshot', 1000, health, { note: 'x'.repeat(100) })
    expect(e.type).toBe('start_snapshot')
    expect(e.data).toMatchObject({ batteryOptimizationsIgnored: false, standbyBucket: 30, pssMb: 370, trimCount: 2 })
    expect(e.data).not.toHaveProperty('availMemMb')
    expect(e.data).not.toHaveProperty('brand')
    expect((e.data['note'] as string).length).toBe(60)
  })
  it('works with no native health at all', () => {
    expect(healthEvent('resume_gap', 5, null, { awayS: 90 })).toEqual({ at: 5, type: 'resume_gap', data: { awayS: 90 } })
  })
  it('builds the device from the health read', () => {
    expect(deviceOf(health, '1.5.0')).toEqual({ brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, appVersion: '1.5.0' })
  })
})

describe('allowEvent', () => {
  it('lets one event of a kind through per window, and each kind separately', () => {
    const last = new Map<string, number>()
    expect(allowEvent(last, 'a', 0, 600_000)).toBe(true)
    expect(allowEvent(last, 'a', 599_999, 600_000)).toBe(false)
    expect(allowEvent(last, 'b', 1000, 600_000)).toBe(true)
    expect(allowEvent(last, 'a', 600_000, 600_000)).toBe(true)
  })
})

describe('resumeGapData', () => {
  it('says nothing for a short trip away', () => { expect(resumeGapData(59_000, 1000)).toBeNull() })
  it('says whether fixes kept coming while the app was away', () => {
    expect(resumeGapData(600_000, 5_000)).toEqual({ awayS: 600, fixAgeS: 5, fixesKeptComing: true })
    expect(resumeGapData(600_000, 580_000)).toEqual({ awayS: 600, fixAgeS: 580, fixesKeptComing: false })
    expect(resumeGapData(600_000, null)).toEqual({ awayS: 600, fixAgeS: null, fixesKeptComing: false })
  })
})

describe('trackingIssueData', () => {
  it('records the issue with the probe result, or "not_run"', () => {
    expect(trackingIssueData('no_signal', 200_000, 190_000, { probe: 'ok', tookS: 3, accuracyM: 25 })).toEqual({ issue: 'no_signal', sinceOnlineS: 200, fixAgeS: 190, probe: 'ok', probeTookS: 3, probeAccuracyM: 25 })
    expect(trackingIssueData('permission', 1000, null, null)).toMatchObject({ issue: 'permission', probe: 'not_run', fixAgeS: null })
  })

  it('adds the start error only when there is one, cut to the 60 characters the server accepts', () => {
    expect(trackingIssueData('not_running', 1000, null, null)).not.toHaveProperty('startError')
    expect(trackingIssueData('not_running', 1000, null, null, null)).not.toHaveProperty('startError')
    expect(trackingIssueData('not_running', 1000, null, null, 'ERR_X: boom')).toMatchObject({ startError: 'ERR_X: boom' })
    expect((trackingIssueData('not_running', 1000, null, null, 'x'.repeat(200)).startError as string).length).toBe(60)
  })
})
