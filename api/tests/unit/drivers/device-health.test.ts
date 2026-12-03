import { describe, it, expect } from 'vitest'
import { mergeDeviceHealth, isOlderVersion, MAX_RECENT_EXITS, type DeviceHealthRow, type DiagnosticsReport } from '@/modules/drivers/device-health'

const NOW = Date.parse('2026-12-02T10:00:00Z')
const MIN = 60_000
const DAY = 86_400_000
const device = { brand: 'vivo', model: 'V2648', sdk: 36, totalMemMb: 7286, appVersion: '1.5.1' }
const report = (over: Partial<DiagnosticsReport> = {}): DiagnosticsReport => ({ device, ...over })
const snapshot = (at: number, data: Record<string, string | number | boolean | null> = {}) => ({
  at, type: 'start_snapshot', data: { batteryOptimizationsIgnored: false, standbyBucket: 10, backgroundRestricted: false, availMemMb: 1617, ...data },
})
const base = (): DeviceHealthRow => mergeDeviceHealth(null, report({ events: [snapshot(NOW - 10 * MIN)] }), NOW)!

describe('mergeDeviceHealth', () => {
  it('builds the first row from the device and a start snapshot', () => {
    const row = base()
    expect(row).toMatchObject({
      app_version: '1.5.1', brand: 'vivo', model: 'V2648', sdk: 36, total_mem_mb: 7286,
      battery_ignored: false, standby_bucket: 10, bg_restricted: false, avail_mem_mb: 1617, snapshot_at: new Date(NOW - 10 * MIN).toISOString(),
      last_issue: null, pinger_stop_reason: null, recent_exits: [],
    })
  })

  it('writes a first row even when the report has only the device', () => {
    expect(mergeDeviceHealth(null, report(), NOW)).toMatchObject({ brand: 'vivo', snapshot_at: null })
  })

  it('returns null when nothing changed, so the caller skips the write', () => {
    const prev = base()
    expect(mergeDeviceHealth(prev, report({ events: [snapshot(NOW - 10 * MIN)] }), NOW)).toBeNull()
    expect(mergeDeviceHealth(prev, report(), NOW)).toBeNull()
  })

  it('moves the snapshot forward, and ignores an older one that arrives late', () => {
    const prev = base()
    const newer = mergeDeviceHealth(prev, report({ events: [snapshot(NOW - MIN, { batteryOptimizationsIgnored: true })] }), NOW)!
    expect(newer.battery_ignored).toBe(true)
    expect(mergeDeviceHealth(newer, report({ events: [snapshot(NOW - 20 * MIN, { batteryOptimizationsIgnored: false })] }), NOW)).toBeNull()
  })

  it('uses the newest of several events of one type in a report', () => {
    const row = mergeDeviceHealth(null, report({ events: [snapshot(NOW - 5 * MIN, { availMemMb: 100 }), snapshot(NOW - MIN, { availMemMb: 900 })] }), NOW)!
    expect(row.avail_mem_mb).toBe(900)
  })

  it('records the last tracking issue with the start error, cut to 60 characters', () => {
    const issue = { at: NOW - MIN, type: 'tracking_issue', data: { issue: 'not_running', startError: 'E'.repeat(200) } }
    const row = mergeDeviceHealth(base(), report({ events: [issue] }), NOW)!
    expect(row.last_issue).toBe('not_running')
    expect(row.last_start_error).toHaveLength(60)
    expect(row.last_issue_at).toBe(new Date(NOW - MIN).toISOString())
  })

  it('a later issue without a start error clears the old error text', () => {
    const first = mergeDeviceHealth(base(), report({ events: [{ at: NOW - 5 * MIN, type: 'tracking_issue', data: { issue: 'not_running', startError: 'boom' } }] }), NOW)!
    const second = mergeDeviceHealth(first, report({ events: [{ at: NOW - MIN, type: 'tracking_issue', data: { issue: 'no_signal' } }] }), NOW)!
    expect(second).toMatchObject({ last_issue: 'no_signal', last_start_error: null })
  })

  it('records why the pinger last stopped', () => {
    const row = mergeDeviceHealth(base(), report({ events: [{ at: NOW - MIN, type: 'pinger_stopped', data: { reason: 'FGS_DEAD' } }] }), NOW)!
    expect(row).toMatchObject({ pinger_stop_reason: 'FGS_DEAD', pinger_stopped_at: new Date(NOW - MIN).toISOString() })
  })

  it('ignores events older than 30 days and events more than a day in the future', () => {
    const stale = { at: NOW - 31 * DAY, type: 'tracking_issue', data: { issue: 'permission' } }
    const future = { at: NOW + 2 * DAY, type: 'tracking_issue', data: { issue: 'services_off' } }
    expect(mergeDeviceHealth(base(), report({ events: [stale, future] }), NOW)).toBeNull()
  })

  it('does not store events it has no field for (resume gaps)', () => {
    expect(mergeDeviceHealth(base(), report({ events: [{ at: NOW - MIN, type: 'resume_gap', data: { awayS: 66 } }] }), NOW)).toBeNull()
  })

  it('keeps exits newest first, never twice, and at most 10', () => {
    const exits = Array.from({ length: 14 }, (_, i) => ({ at: NOW - (i + 1) * MIN, reason: 'low_memory', importance: 125 }))
    const first = mergeDeviceHealth(base(), report({ exits }), NOW)!
    expect(first.recent_exits).toHaveLength(MAX_RECENT_EXITS)
    expect(first.recent_exits[0]!.at).toBe(NOW - MIN)
    expect(mergeDeviceHealth(first, report({ exits }), NOW)).toBeNull() // the same report again changes nothing
    const more = mergeDeviceHealth(first, report({ exits: [{ at: NOW, reason: 'other', importance: 400 }] }), NOW)!
    expect(more.recent_exits[0]).toEqual({ at: NOW, reason: 'other', importance: 400 })
    expect(more.recent_exits).toHaveLength(MAX_RECENT_EXITS)
  })

  it('keeps two different exits that share a millisecond', () => {
    const row = mergeDeviceHealth(base(), report({ exits: [{ at: NOW - MIN, reason: 'crash', importance: 125 }, { at: NOW - MIN, reason: 'other', importance: 125 }] }), NOW)!
    expect(row.recent_exits.map((e) => e.reason).sort()).toEqual(['crash', 'other'])
  })

  it('stores null for a number outside its column instead of failing the whole report', () => {
    const events = [snapshot(NOW - MIN, { standbyBucket: 100_000, availMemMb: 3e9 }), { at: NOW - MIN, type: 'pinger_stopped', data: { reason: 'FGS_DEAD' } }]
    const row = mergeDeviceHealth(base(), report({ events, exits: [{ at: NOW - 2 * MIN, reason: 'other', importance: 99_999 }] }), NOW)!
    expect(row).toMatchObject({ standby_bucket: null, avail_mem_mb: null, pinger_stop_reason: 'FGS_DEAD' })
    expect(row.recent_exits[0]).toEqual({ at: NOW - 2 * MIN, reason: 'other', importance: -1 })
  })

  it('drops exits older than 90 days, and fills a missing reason and importance', () => {
    const row = mergeDeviceHealth(base(), report({ exits: [{ at: NOW - 91 * DAY, reason: 'other' }, { at: NOW - MIN, reason: '' }] }), NOW)!
    expect(row.recent_exits).toEqual([{ at: NOW - MIN, reason: 'unknown', importance: -1 }])
  })

  it('takes the device fields from the newest report even with no events', () => {
    const row = mergeDeviceHealth(base(), report({ device: { ...device, appVersion: '1.5.2' } }), NOW)!
    expect(row.app_version).toBe('1.5.2')
  })

  it('does not change the previous row object', () => {
    const prev = base()
    const copy = JSON.stringify(prev)
    mergeDeviceHealth(prev, report({ exits: [{ at: NOW - MIN, reason: 'other', importance: 125 }] }), NOW)
    expect(JSON.stringify(prev)).toBe(copy)
  })
})

describe('device fields and app version', () => {
  const withVersion = (v: string | null) => report({ device: { ...device, appVersion: v as unknown as string } })
  it('a late report from an older app build does not roll the device fields back', () => {
    const prev = mergeDeviceHealth(null, report({ device: { ...device, appVersion: '1.5.1', model: 'NEW' } }), NOW)!
    expect(mergeDeviceHealth(prev, report({ device: { ...device, appVersion: '1.5.0', model: 'OLD' } }), NOW)).toBeNull()
  })
  it('a newer build updates them', () => {
    const prev = mergeDeviceHealth(null, report({ device: { ...device, appVersion: '1.5.0' } }), NOW)!
    expect(mergeDeviceHealth(prev, report({ device: { ...device, appVersion: '1.5.1' } }), NOW)).toMatchObject({ app_version: '1.5.1' })
  })
  it('an empty value keeps what is stored instead of erasing it', () => {
    const prev = base()
    expect(mergeDeviceHealth(prev, withVersion(null), NOW)).toBeNull()
    expect(mergeDeviceHealth(prev, report({ device: { ...device, brand: '' } }), NOW)).toBeNull()
  })
  it('compares dotted versions numerically', () => {
    expect(isOlderVersion('1.5.0', '1.5.1')).toBe(true)
    expect(isOlderVersion('1.10.0', '1.9.0')).toBe(false)
    expect(isOlderVersion('1.5.1', '1.5.1')).toBe(false)
    expect(isOlderVersion('1.5', '1.5.1')).toBe(true)
    expect(isOlderVersion('x', '1.5.1')).toBe(false)
    expect(isOlderVersion(null, '1.5.1')).toBe(false)
  })
})
