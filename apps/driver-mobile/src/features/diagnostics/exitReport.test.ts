import { describe, it, expect } from 'vitest'
import { buildExitPayload, newestExitAt, type ExitReport } from './exitReport'

const exit = (at: number, importance = 400) => ({ at, reason: 'other', importance, pssMb: 300, rssMb: 400, description: 'too many empty' })
const report = (exits: ReturnType<typeof exit>[]): ExitReport => ({ brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, exits })

describe('buildExitPayload', () => {
  it('reports only exits newer than the last report, with the device and app version', () => {
    const p = buildExitPayload(report([exit(300), exit(200), exit(100)]), 150, '1.5.0')!
    expect(p.exits.map((e) => e.at)).toEqual([300, 200])
    expect(p.device).toEqual({ brand: 'realme', model: 'RMX3381', sdk: 33, totalMemMb: 5625, lowRam: false, appVersion: '1.5.0' })
    expect(newestExitAt(p)).toBe(300)
  })
  it('says nothing when there is nothing new, nothing recorded, or no native module', () => {
    expect(buildExitPayload(report([exit(100)]), 100, '1.5.0')).toBeNull()
    expect(buildExitPayload(report([]), 0, '1.5.0')).toBeNull()
    expect(buildExitPayload(null, 0, '1.5.0')).toBeNull()
  })
  it('never sends more than 20 exits', () => {
    const many = Array.from({ length: 30 }, (_, i) => exit(1000 - i))
    expect(buildExitPayload(report(many), 0, '1.5.0')!.exits).toHaveLength(20)
  })
})
