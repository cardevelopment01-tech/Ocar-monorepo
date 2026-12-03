// The latest thing the driver app told us about its phone, kept as one small row per driver (table driver_device_health, migration 168).
// Pure: no database, clock or Redis in here, so every rule below is unit tested. The report is the body of POST /drivers/me/diagnostics, already
// validated and bounded by diagnosticsSchema; the checks here are about meaning (old, future, repeated), not shape.

export interface ExitRecord { at: number; reason: string; importance: number }

export interface DeviceHealthRow {
  app_version: string | null
  brand: string | null
  model: string | null
  sdk: number | null
  total_mem_mb: number | null
  battery_ignored: boolean | null
  standby_bucket: number | null
  bg_restricted: boolean | null
  avail_mem_mb: number | null
  snapshot_at: string | null
  last_issue: string | null
  last_issue_at: string | null
  last_start_error: string | null
  pinger_stop_reason: string | null
  pinger_stopped_at: string | null
  recent_exits: ExitRecord[]
}

export interface DiagnosticsReport {
  device: { brand: string; model: string; sdk: number; totalMemMb: number; appVersion: string }
  exits?: Array<{ at: number; reason: string; importance?: number }>
  events?: Array<{ at: number; type: string; data: Record<string, string | number | boolean | null> }>
}

export const MAX_RECENT_EXITS = 10
const DAY_MS = 86_400_000
const EVENT_MAX_AGE_MS = 30 * DAY_MS
const EXIT_MAX_AGE_MS = 90 * DAY_MS // Android keeps old exits, and a phone reports them once it is back online
const FUTURE_SLACK_MS = DAY_MS // a phone clock a little ahead is believed; a year ahead is not

const EMPTY: DeviceHealthRow = {
  app_version: null, brand: null, model: null, sdk: null, total_mem_mb: null,
  battery_ignored: null, standby_bucket: null, bg_restricted: null, avail_mem_mb: null, snapshot_at: null,
  last_issue: null, last_issue_at: null, last_start_error: null, pinger_stop_reason: null, pinger_stopped_at: null,
  recent_exits: [],
}

const inWindow = (at: number, now: number, maxAgeMs: number): boolean => Number.isFinite(at) && at <= now + FUTURE_SLACK_MS && at >= now - maxAgeMs
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null)
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
/** A whole number inside the range the column (or the display) can hold, else null: one absurd value must not make the whole write fail. */
const int = (v: unknown, min = -2_147_483_648, max = 2_147_483_647): number | null => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const n = Math.trunc(v)
  return n >= min && n <= max ? n : null
}
const iso = (ms: number): string => new Date(ms).toISOString()
/** True when `next` is a lower app version than `prev` (dotted numbers, missing parts read as 0). Unparseable on either side: not older. */
export function isOlderVersion(next: string | null, prev: string | null): boolean {
  const parts = (v: string | null): number[] | null => {
    if (!v) return null
    const p = v.split(/[.+-]/).map((x) => Number.parseInt(x, 10))
    return p.length > 0 && p.every(Number.isFinite) ? p : null
  }
  const a = parts(next)
  const b = parts(prev)
  if (!a || !b) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x < y
  }
  return false
}

const isNewer = (atMs: number, storedIso: string | null): boolean => storedIso === null || atMs >= Date.parse(storedIso)

/** The newest event of a type that is not stale or from the future. */
function latestEvent(events: NonNullable<DiagnosticsReport['events']>, type: string, now: number) {
  let best: (typeof events)[number] | undefined
  for (const e of events) if (e.type === type && inWindow(e.at, now, EVENT_MAX_AGE_MS) && (!best || e.at > best.at)) best = e
  return best
}

/**
 * The row after applying a report to what is stored, or null when nothing would change (so the caller skips the write). Each group of fields
 * moves forward only: an event older than the one already stored is ignored, so a phone that reports out of order never rolls the row back.
 * The device fields always come from the newest report.
 */
export function mergeDeviceHealth(prev: DeviceHealthRow | null, report: DiagnosticsReport, now: number): DeviceHealthRow | null {
  const base = prev ?? EMPTY
  const next: DeviceHealthRow = { ...base, recent_exits: base.recent_exits }
  const d = report.device
  // The device fields come from the newest report, but a late report from an OLDER app build (queued before an update, or from a second phone)
  // must not roll them back, and a field that arrives empty keeps what is stored.
  const reportedVersion = str(d.appVersion, 20)
  if (!isOlderVersion(reportedVersion, base.app_version)) {
    next.app_version = reportedVersion ?? base.app_version
    next.brand = str(d.brand, 40) ?? base.brand
    next.model = str(d.model, 60) ?? base.model
    next.sdk = int(d.sdk) ?? base.sdk
    next.total_mem_mb = int(d.totalMemMb) ?? base.total_mem_mb
  }

  const events = report.events ?? []

  const snap = latestEvent(events, 'start_snapshot', now)
  if (snap && isNewer(snap.at, base.snapshot_at)) {
    next.battery_ignored = bool(snap.data['batteryOptimizationsIgnored'])
    next.standby_bucket = int(snap.data['standbyBucket'], -1, 1000) // SMALLINT column
    next.bg_restricted = bool(snap.data['backgroundRestricted'])
    next.avail_mem_mb = int(snap.data['availMemMb'], 0, 10_000_000)
    next.snapshot_at = iso(snap.at)
  }

  const issue = latestEvent(events, 'tracking_issue', now)
  if (issue && isNewer(issue.at, base.last_issue_at)) {
    next.last_issue = str(issue.data['issue'], 30)
    next.last_start_error = str(issue.data['startError'], 60)
    next.last_issue_at = iso(issue.at)
  }

  const stop = latestEvent(events, 'pinger_stopped', now)
  if (stop && isNewer(stop.at, base.pinger_stopped_at)) {
    next.pinger_stop_reason = str(stop.data['reason'], 30)
    next.pinger_stopped_at = iso(stop.at)
  }

  // Exits: merged by time and reason (the same exit is never listed twice, two different ones in the same millisecond both stay), newest first,
  // at most MAX_RECENT_EXITS.
  const exitKey = (e: ExitRecord): string => `${e.at}:${e.reason}`
  const merged = new Map<string, ExitRecord>(base.recent_exits.map((e) => [exitKey(e), e]))
  for (const e of report.exits ?? []) {
    if (!inWindow(e.at, now, EXIT_MAX_AGE_MS)) continue
    const rec: ExitRecord = { at: e.at, reason: str(e.reason, 30) ?? 'unknown', importance: int(e.importance, -1, 1000) ?? -1 }
    merged.set(exitKey(rec), rec)
  }
  next.recent_exits = [...merged.values()].sort((a, b) => b.at - a.at).slice(0, MAX_RECENT_EXITS)

  return prev !== null && sameRow(prev, next) ? null : next
}

function sameRow(a: DeviceHealthRow, b: DeviceHealthRow): boolean {
  for (const k of Object.keys(EMPTY) as Array<keyof DeviceHealthRow>) {
    if (k === 'recent_exits') { if (JSON.stringify(a.recent_exits) !== JSON.stringify(b.recent_exits)) return false } else if (a[k] !== b[k]) return false
  }
  return true
}
