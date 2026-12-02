// Plain-words labels for the "Phone and tracking" panel of the driver page. Pure, so the wording is tested without rendering anything.
// The facts come from the driver app (api: driver_device_health); an unknown value is shown as such, never guessed.

export interface DeviceHealthExit { at: number; reason: string; importance: number }

export interface DeviceHealth {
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
  recent_exits: DeviceHealthExit[]
  updated_at: string
}

export type Tone = 'ok' | 'warn' | 'muted'
export interface Labelled { text: string; tone: Tone }

const ANDROID: Record<number, string> = { 29: '10', 30: '11', 31: '12', 32: '12L', 33: '13', 34: '14', 35: '15', 36: '16', 37: '17' }

export function androidLabel(sdk: number | null): string {
  if (sdk === null) return '—'
  return ANDROID[sdk] ? `Android ${ANDROID[sdk]}` : `Android (API ${sdk})`
}

export function ramLabel(mb: number | null): string {
  if (mb === null) return '—'
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`
}

export function phoneLabel(h: Pick<DeviceHealth, 'brand' | 'model'>): string {
  const brand = h.brand ? h.brand.charAt(0).toUpperCase() + h.brand.slice(1) : ''
  // Some phones report the brand inside the model ("motorola razr 60"): do not say it twice.
  const model = h.model ?? ''
  const joined = model.toLowerCase().startsWith(brand.toLowerCase()) && brand ? model : `${brand} ${model}`.trim()
  return joined || '—'
}

export function batteryLabel(ignored: boolean | null): Labelled {
  if (ignored === true) return { text: 'Exempt: Ocar is not battery-optimised', tone: 'ok' }
  if (ignored === false) return { text: 'Not exempt: the phone may stop Ocar in the background', tone: 'warn' }
  return { text: 'Not reported', tone: 'muted' }
}

const BUCKET: Record<number, string> = { 10: 'Active', 20: 'Working set', 30: 'Frequent', 40: 'Rare', 45: 'Restricted' }
export function standbyLabel(bucket: number | null): Labelled {
  if (bucket === null || bucket < 0) return { text: 'Not reported', tone: 'muted' }
  const text = BUCKET[bucket] ?? `Bucket ${bucket}`
  return { text, tone: bucket >= 40 ? 'warn' : 'ok' }
}

export function backgroundLabel(restricted: boolean | null): Labelled {
  if (restricted === true) return { text: 'Background use restricted for Ocar', tone: 'warn' }
  if (restricted === false) return { text: 'Not restricted', tone: 'ok' }
  return { text: 'Not reported', tone: 'muted' }
}

const ISSUE: Record<string, string> = {
  permission: 'Location permission missing',
  background_permission: 'Background location not allowed',
  services_off: 'Phone location is switched off',
  not_running: 'Location service not running',
  no_signal: 'No location signal',
}
export const issueLabel = (issue: string | null): string => (issue ? (ISSUE[issue] ?? issue.replace(/_/g, ' ')) : 'None reported')

const REASON: Record<string, string> = {
  low_memory: 'Low memory',
  other: 'Phone or system (other)',
  user_requested: 'Closed by the driver or an update',
  package_updated: 'App update',
  crash: 'Crash',
  anr: 'App not responding',
  signaled: 'Signalled',
  unknown: 'Unknown',
}
export const exitReasonLabel = (reason: string): string => REASON[reason] ?? reason.replace(/_/g, ' ')

/** Android's importance when the app was ended: 100 on screen, 125 running its location service, 400 cached in the background. */
export function exitStateLabel(importance: number): string {
  if (importance < 0) return ''
  if (importance <= 100) return 'while on screen'
  if (importance <= 125) return 'while tracking'
  if (importance >= 400) return 'in the background, not tracking'
  return 'in the background'
}
