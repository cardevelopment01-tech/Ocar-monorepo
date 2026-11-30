import { describe, it, expect } from 'vitest'
import { buildStartPayload, newestExitAt, type ExitReport } from './exitReport'
import type { NativeHealth } from './healthEvent'

const exit = (at: number, importance = 400) => ({ at, reason: 'other', importance, pssMb: 300, rssMb: 400, description: 'too many empty' })
const report = (exits: ReturnType<typeof exit>[]): ExitReport => ({ brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, exits })
const health: NativeHealth = { brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, standbyBucket: 30, pssMb: 370 }
const args = { report: report([exit(300), exit(200), exit(100)]), health, lastReportedAt: 150, appVersion: '1.5.0', now: 1000 }

describe('buildStartPayload', () => {
  it('reports only exits newer than the last report, plus a health snapshot, with the device and app version', () => {
    const p = buildStartPayload(args)!
    expect(p.exits.map((e) => e.at)).toEqual([300, 200])
    expect(p.device).toEqual({ brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, appVersion: '1.5.0' })
    expect(p.events).toEqual([{ at: 1000, type: 'start_snapshot', data: { standbyBucket: 30, pssMb: 370 } }])
    expect(newestExitAt(p)).toBe(300)
  })
  it('still sends the snapshot when there are no new exits, and remembers nothing new', () => {
    const p = buildStartPayload({ ...args, lastReportedAt: 300 })!
    expect(p.exits).toEqual([])
    expect(p.events).toHaveLength(1)
    expect(newestExitAt(p)).toBeNull()
  })
  it('works with only one of the two native reads, and says nothing without the native module', () => {
    expect(buildStartPayload({ ...args, health: null })!.events[0]!.data).toEqual({})
    expect(buildStartPayload({ ...args, report: null })!.exits).toEqual([])
    expect(buildStartPayload({ ...args, report: null, health: null })).toBeNull()
  })
  it('never sends more than 20 exits', () => {
    const many = Array.from({ length: 30 }, (_, i) => exit(1000 - i))
    expect(buildStartPayload({ ...args, report: report(many), lastReportedAt: 0 })!.exits).toHaveLength(20)
  })
})
