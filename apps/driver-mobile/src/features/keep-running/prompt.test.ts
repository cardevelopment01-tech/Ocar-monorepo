import { describe, it, expect } from 'vitest'
import { PROMPT_AGAIN_AFTER_MS, lostBatteryExemption, parsePromptState, shouldShowKeepRunning } from './prompt'

const DAY = 24 * 60 * 60 * 1000
const last = { at: 1_000_000_000_000, appVersion: '1.6.0', androidBuild: 'TP1A.220624.014' }
const same = { now: last.at + DAY, appVersion: '1.6.0', androidBuild: 'TP1A.220624.014' }

// Value: protects=a driver is shown the battery/autostart guide at the first go-online and again after an app update, an Android update or 30 days, and not
// on every go-online; fails_when=the version, build or 30-day check is dropped, or the first-time case stops returning true; why_new=the prompt is new in
// this change; seam=none (pure); no_claim=that the screen opens or that the driver follows the steps.
describe('shouldShowKeepRunning', () => {
  it('shows it the first time', () => { expect(shouldShowKeepRunning(null, same)).toBe(true) })
  it('does not show it again the next day on the same app and Android build', () => { expect(shouldShowKeepRunning(last, same)).toBe(false) })
  it('shows it again when the app version changes', () => { expect(shouldShowKeepRunning(last, { ...same, appVersion: '1.6.1' })).toBe(true) })
  it('shows it again when the Android build changes', () => { expect(shouldShowKeepRunning(last, { ...same, androidBuild: 'UP1A.231005.007' })).toBe(true) })
  it('shows it again after exactly 30 days, not one millisecond before', () => {
    expect(shouldShowKeepRunning(last, { ...same, now: last.at + PROMPT_AGAIN_AFTER_MS - 1 })).toBe(false)
    expect(shouldShowKeepRunning(last, { ...same, now: last.at + PROMPT_AGAIN_AFTER_MS })).toBe(true)
  })
  it('a phone clock set back is not "due"', () => { expect(shouldShowKeepRunning(last, { ...same, now: last.at - 5 * DAY })).toBe(false) })
})

describe('parsePromptState', () => {
  it('round-trips a saved state', () => { expect(parsePromptState(JSON.stringify(last))).toEqual(last) })
  it('treats nothing, garbage and the wrong shape as never shown', () => {
    for (const raw of [null, '', 'not json', '{}', '{"at":"x","appVersion":"1","androidBuild":"b"}', '[1,2]', 'null']) {
      expect(parsePromptState(raw)).toBeNull()
    }
  })
})

describe('battery exemption flip', () => {
  const exemptLast = { ...last, exempt: true }
  it('shows the guide again when the exemption was on and is now off, even the next day', () => {
    expect(shouldShowKeepRunning(exemptLast, { ...same, exempt: false })).toBe(true)
    expect(lostBatteryExemption(exemptLast, { ...same, exempt: false })).toBe(true)
  })
  it('does not nag when it is still on, or was never on, or is unknown', () => {
    expect(lostBatteryExemption(exemptLast, { ...same, exempt: true })).toBe(false)
    expect(lostBatteryExemption({ ...last, exempt: false }, { ...same, exempt: false })).toBe(false)
    expect(lostBatteryExemption(exemptLast, { ...same, exempt: null })).toBe(false)
    expect(lostBatteryExemption(last, { ...same, exempt: false })).toBe(false)
  })
  it('keeps the saved exemption through a save and load', () => {
    expect(parsePromptState(JSON.stringify(exemptLast))).toEqual(exemptLast)
  })
})
