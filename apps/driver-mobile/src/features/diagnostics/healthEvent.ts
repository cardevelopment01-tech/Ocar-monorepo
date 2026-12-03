// Small structured events that explain "why did this driver go quiet": what Android is doing to the app (battery switch, standby bucket, memory), how
// long the app was away from the screen and whether location kept arriving meanwhile, and a GPS test when the app says it has no signal.
// Pure builders and rate limiting, so they are unit tested; the sending lives in diagnostics.ts.

export type HealthEventType = 'start_snapshot' | 'resume_gap' | 'tracking_issue' | 'pinger_stopped'
export type EventData = Record<string, string | number | boolean | null>
export type HealthEvent = { at: number; type: HealthEventType; data: EventData }

export type Device = { brand: string; model: string; sdk: number; totalMemMb: number; lowRam: boolean; appVersion: string }

/** What the native OcarOverlay.getHealth() returns: the device facts plus the health ones (each may be missing on a phone that refuses it). */
export type NativeHealth = {
  brand: string; model: string; sdk: number; totalMemMb: number; lowRam: boolean
  batteryOptimizationsIgnored?: boolean | null
  /** 10 active, 20 working set, 30 frequent, 40 rare, 45 restricted; -1 unknown. */
  standbyBucket?: number
  backgroundRestricted?: boolean | null
  pssMb?: number; availMemMb?: number; lowMemory?: boolean
  trimCount?: number; lastTrimLevel?: number
}

const HEALTH_KEYS = ['batteryOptimizationsIgnored', 'standbyBucket', 'backgroundRestricted', 'pssMb', 'availMemMb', 'lowMemory', 'trimCount', 'lastTrimLevel'] as const

export function deviceOf(h: Pick<NativeHealth, 'brand' | 'model' | 'sdk' | 'totalMemMb' | 'lowRam'>, appVersion: string): Device {
  return { brand: h.brand.slice(0, 40), model: h.model.slice(0, 60), sdk: h.sdk, totalMemMb: h.totalMemMb, lowRam: h.lowRam, appVersion: appVersion.slice(0, 20) }
}

/** The event's data: the health figures the phone gave, plus whatever the caller measured. Anything missing is simply left out. */
export function healthEvent(type: HealthEventType, now: number, health: NativeHealth | null, extra: EventData = {}): HealthEvent {
  const data: EventData = {}
  for (const k of HEALTH_KEYS) { const v = health?.[k]; if (v !== undefined) data[k] = v }
  for (const [k, v] of Object.entries(extra)) data[k.slice(0, 30)] = typeof v === 'string' ? v.slice(0, 60) : v
  return { at: now, type, data }
}

/** One event of a kind per window, so a phone that flaps does not flood the server. Records the send when it returns true. */
export function allowEvent(last: Map<string, number>, key: string, now: number, minGapMs: number): boolean {
  const prev = last.get(key)
  if (prev !== undefined && now - prev < minGapMs) return false
  last.set(key, now)
  return true
}

/** Seconds, rounded; null when unknown. */
export const secs = (ms: number | null | undefined): number | null => (ms == null ? null : Math.round(ms / 1000))

/** The driver came back to the app after `awayMs`. `fixAgeMs` is how old the newest location fix is now: if it is about as long as the time away,
 *  location stopped arriving the moment the app left the screen. Null when the trip was too short to say anything. */
export function resumeGapData(awayMs: number, fixAgeMs: number | null, minAwayMs = 60_000): EventData | null {
  if (awayMs < minAwayMs) return null
  return { awayS: secs(awayMs), fixAgeS: secs(fixAgeMs), fixesKeptComing: fixAgeMs !== null && fixAgeMs < Math.min(awayMs, 120_000) }
}

export type GpsProbe = { probe: 'ok' | 'timeout' | 'error'; tookS: number | null; accuracyM: number | null }

/** Flat data for a confirmed tracking problem: which one, how long it has been quiet, and the result of one GPS test (when it was run). */
export function trackingIssueData(issue: string, sinceOnlineMs: number, fixAgeMs: number | null, probe: GpsProbe | null, startError: string | null = null): EventData {
  const data: EventData = { issue, sinceOnlineS: secs(sinceOnlineMs), fixAgeS: secs(fixAgeMs), probe: probe?.probe ?? 'not_run', probeTookS: probe?.tookS ?? null, probeAccuracyM: probe?.accuracyM ?? null }
  if (startError) data['startError'] = startError.slice(0, 60)
  return data
}
