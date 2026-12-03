import { describe, it, expect } from 'vitest'
import {
  acceptFix, decideWatchdog, FRESH_FIX_MS, MAX_REARMS_PER_SESSION, REARM_MIN_GAP_MS, RIDE_REARM_WITHOUT_MOVEMENT_MS, SILENT_AFTER_IDLE_MS, SILENT_AFTER_RIDE_MS,
  TASK_TAKEOVER_MS, taskJustDelivered, taskSilentMs, type WatchdogInput,
} from './trackingWatchPolicy'

// Value: protects=the app only treats its background location task as dead after a window that a stopped car or a normal idle gap cannot
// reach, never acts from the background or offline, never restarts the task in a loop, and never accepts two GPS clients' fixes at once;
// fails_when=a threshold drops below the fix interval, the foreground or online check is removed, the re-arm cap or spacing is dropped, or a
// watcher fix is accepted while the task delivers; why_new=on 2 Dec the task delivered nothing for 30 minutes and the app did nothing;
// seam=none (pure functions); no_claim=that the real task or watcher behave (device test).

const base = (over: Partial<WatchdogInput> = {}): WatchdogInput => ({ online: true, foreground: true, onRide: false, silentMs: 0, movement: false, rearms: 0, msSinceLastRearm: null, ...over })

describe('thresholds', () => {
  it('are longer than the fix intervals they guard', () => {
    expect(SILENT_AFTER_IDLE_MS).toBeGreaterThan(2 * 30_000) // idle fixes every 30 s
    expect(SILENT_AFTER_RIDE_MS).toBeGreaterThan(3_000 * 5) // ride fixes every 3 s, and a stopped car sends none
  })
})

describe('taskSilentMs', () => {
  it('counts from the last task fix, or from the later of coming online and coming to the front', () => {
    expect(taskSilentMs(100_000, 90_000, 0)).toBe(10_000)
    expect(taskSilentMs(100_000, null, 40_000)).toBe(60_000)
    expect(taskSilentMs(100_000, 10_000, 95_000)).toBe(5_000) // came to the front 5 s ago: the old fix does not count as silence
  })
})

describe('decideWatchdog', () => {
  it('does nothing while the task is within its window', () => {
    expect(decideWatchdog(base({ silentMs: SILENT_AFTER_IDLE_MS - 1 }))).toEqual({ fallback: false, rearm: false })
  })

  it('falls back and re-arms once the idle window passes', () => {
    expect(decideWatchdog(base({ silentMs: SILENT_AFTER_IDLE_MS }))).toEqual({ fallback: true, rearm: true })
  })

  it('in a ride falls back after the shorter window but re-arms only on proof the phone moves, or after a long silence', () => {
    const ride = base({ onRide: true })
    expect(decideWatchdog({ ...ride, silentMs: SILENT_AFTER_RIDE_MS - 1 })).toEqual({ fallback: false, rearm: false })
    // a car stopped at a light is silent too: no restart yet
    expect(decideWatchdog({ ...ride, silentMs: SILENT_AFTER_RIDE_MS })).toEqual({ fallback: true, rearm: false })
    expect(decideWatchdog({ ...ride, silentMs: SILENT_AFTER_RIDE_MS, movement: true })).toEqual({ fallback: true, rearm: true })
    expect(decideWatchdog({ ...ride, silentMs: RIDE_REARM_WITHOUT_MOVEMENT_MS - 1 })).toEqual({ fallback: true, rearm: false })
    expect(decideWatchdog({ ...ride, silentMs: RIDE_REARM_WITHOUT_MOVEMENT_MS })).toEqual({ fallback: true, rearm: true })
  })

  it('never acts offline or from the background', () => {
    expect(decideWatchdog(base({ online: false, silentMs: 999_999 }))).toEqual({ fallback: false, rearm: false })
    expect(decideWatchdog(base({ foreground: false, silentMs: 999_999 }))).toEqual({ fallback: false, rearm: false })
  })

  it('spaces re-arms and caps them, while the fallback keeps running', () => {
    const silent = { silentMs: 999_999 }
    expect(decideWatchdog(base({ ...silent, rearms: 1, msSinceLastRearm: REARM_MIN_GAP_MS - 1 }))).toEqual({ fallback: true, rearm: false })
    expect(decideWatchdog(base({ ...silent, rearms: 1, msSinceLastRearm: REARM_MIN_GAP_MS }))).toEqual({ fallback: true, rearm: true })
    expect(decideWatchdog(base({ ...silent, rearms: MAX_REARMS_PER_SESSION, msSinceLastRearm: 10 * REARM_MIN_GAP_MS }))).toEqual({ fallback: true, rearm: false })
  })
})

describe('acceptFix', () => {
  it('always takes a task fix', () => {
    expect(acceptFix('task', 1_000, 999)).toBe(true)
  })
  it('takes a watcher fix only when the task has been quiet for the takeover window', () => {
    expect(acceptFix('watch', 100_000, 100_000 - TASK_TAKEOVER_MS + 1)).toBe(false)
    expect(acceptFix('watch', 100_000, 100_000 - TASK_TAKEOVER_MS)).toBe(true)
    expect(acceptFix('watch', 100_000, null)).toBe(true)
  })
})

describe('taskJustDelivered', () => {
  it('is true only for a fix a moment ago, far shorter than the silence windows (the service can die while the app lives on)', () => {
    expect(FRESH_FIX_MS).toBeLessThan(SILENT_AFTER_RIDE_MS)
    expect(taskJustDelivered(100_000, 100_000 - FRESH_FIX_MS + 1)).toBe(true)
    expect(taskJustDelivered(100_000, 100_000 - FRESH_FIX_MS)).toBe(false)
    expect(taskJustDelivered(100_000, null)).toBe(false)
  })
})
