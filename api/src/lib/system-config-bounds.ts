// Server-side guardrails for system_config edits. `validateConfigValue` only checks that a
// value parses as its declared type; a typo like commission_percent = 1500 parses fine but
// would break payments. Bounds are the source of truth — the admin UI reads them from the
// list response (min/max) for inline validation, and the PATCH route enforces them here.
//
// Keys not listed are unbounded (type check only), so a newly added key is editable
// without touching this file.

export interface ConfigBounds { min: number; max: number }

const BOUNDS: Record<string, ConfigBounds> = {
  commission_percent:               { min: 0, max: 50 },
  // Advance bookings (Dispatch desk > Policy); same ranges as lib/advance-policy.ts POLICY_KEYS.
  advance_late_cancel_window_min:   { min: 0, max: 1_440 },
  advance_late_cancel_fee_percent:  { min: 0, max: 100 },
  advance_late_cancel_fee_cap:      { min: 0, max: 5_000 },
  advance_late_cancel_fee_flat:     { min: 0, max: 5_000 },
  advance_reschedule_max:           { min: 0, max: 10 },
  advance_search_grace_min:         { min: 0, max: 60 },
  instant_payout_fee:               { min: 0, max: 1_000 },
  tds_rate_with_pan_pct:            { min: 0, max: 100 },
  tds_rate_without_pan_pct:         { min: 0, max: 100 },
  payout_hold_hours:                { min: 0, max: 720 },
  settlement_auto_approve_limit:    { min: 0, max: 10_000_000 },
  // Negative on purpose: ops uses -999999 to disable the recharge gate entirely.
  driver_minimum_balance:           { min: -1_000_000, max: 100_000 },
  cash_collection_tolerance:        { min: 0, max: 1_000 },
  driver_warning_suspend_threshold: { min: 1, max: 20 },
  driver_warning_window_days:       { min: 1, max: 365 },
  call_masking_max_calls_per_ride:  { min: 1, max: 50 },
  call_masking_credit_floor:        { min: 0, max: 100_000 },
  cashback_ride_percent:            { min: 0, max: 50 },
  cashback_expiry_days:             { min: 1, max: 3_650 },
  referral_referrer_bonus:          { min: 0, max: 10_000 },
  referral_referee_bonus:           { min: 0, max: 10_000 },
  exotel_max_calls_per_ride:        { min: 1, max: 50 },
  exotel_call_time_limit_seconds:   { min: 30, max: 3_600 },
  exotel_daily_budget_inr:          { min: 0, max: 100_000 },
  // The largest share of the eligible fare an offer may take off; driver-funded, so keep it at or under the normal commission.
  offers_max_discount_percent:      { min: 0, max: 50 },
  verification_face_pass_min:       { min: 1, max: 100 },
  verification_face_review_min:     { min: 0, max: 100 },
  verification_plate_max_edits:     { min: 0, max: 5 },
  verification_plate_review_edits:  { min: 0, max: 5 },
  verification_min_brightness:      { min: 0, max: 100 },
  verification_min_sharpness:       { min: 0, max: 100 },
  verification_retake_max:          { min: 1, max: 10 },
  verification_review_daily_budget: { min: 1, max: 1_000 },
  spot_check_rides_min:             { min: 1, max: 20 },
  spot_check_rides_max:             { min: 1, max: 20 },
  spot_check_long_ride_km:          { min: 1, max: 2_000 },
  spot_check_long_ride_minutes:     { min: 1, max: 1_440 },
  // Idle driver sweep (cleanup worker). Pause: how long a driver may be silent before they stop getting offers. Offline: before the session ends.
  driver_idle_pause_seconds:        { min: 30, max: 900 },
  driver_idle_offline_minutes:      { min: 5, max: 240 },
  // Native pinger cohort share, and how long a silent (paused) driver can still be matched and pushed an offer.
  native_pinger_percent:            { min: 0, max: 100 },
  driver_match_grace_seconds:       { min: 60, max: 900 },
  // Most stops a city ride may have; the global ceiling (MAX_STOPS_PER_RIDE) is 3, so a higher value would only be ignored.
  city_ride_max_stops:              { min: 0, max: 3 },
  // GST rates in percent: the commission invoice backs this out of the amount cut, so a typo like 180 would invoice the wrong tax on every driver.
  package_gst_percent:              { min: 0, max: 50 },
  // Onboarding reminders: days after a driver's last progress. The four must also stay in order (see kycDayOrderError).
  kyc_reminder_day_1:               { min: 1, max: 30 },
  kyc_reminder_day_2:               { min: 1, max: 30 },
  kyc_reminder_day_3:               { min: 1, max: 30 },
  kyc_pause_day:                    { min: 1, max: 30 },
  commission_gst_percent:           { min: 0, max: 50 },
}

// Typed `string` in the table but really booleans — free text here would silently break the reader.
const ALLOWED_VALUES: Record<string, readonly string[]> = {
  cash_collection_enabled: ['true', 'false'],
  // Read as on only when exactly 'true': a typo must be refused, not left looking like an enabled switch.
  kyc_reminders_enabled: ['true', 'false'],
  kyc_catchup_enabled: ['true', 'false'],
  // Read as on only when exactly 'true': a typo must be refused, not left looking like an enabled switch.
  dispatch_no_resend_enabled: ['true', 'false'],
  assignment_unseen_alert_enabled: ['true', 'false'],
  dispatch_head_start_enabled: ['true', 'false'],
  dispatch_spread_enabled: ['true', 'false'],
  eta_shadow_enabled: ['true', 'false'],
  dispatch_fast_rounds_enabled: ['true', 'false'],
  dispatch_decision_log_enabled: ['true', 'false'],
  // Anything but exactly 'true' reads as off, so a typo here would silently disable payments.
  mobile_payments_enabled: ['true', 'false'],
  app_update_enabled: ['true', 'false'],
  // Read as on only when exactly 'true'; a typo would silently leave a kill switch looking off.
  offers_enabled: ['true', 'false'],
  offers_cash_discounts_enabled: ['true', 'false'],
  // 'false' lifts the cash-discount driver-version guard (internal testing); anything else must be refused, not read as on.
  offers_cash_guard_enforced: ['true', 'false'],
  offers_cashback_enabled: ['true', 'false'],
  // Read as on only when exactly 'true': a typo must be refused, not left looking like an enabled switch.
  city_rides_enabled: ['true', 'false'],
  // Read as on only when exactly 'true': a typo must be refused, not left looking like an enabled kill switch.
  trip_share_enabled: ['true', 'false'],
  // Read as on only when exactly 'true': a typo must be refused, not left looking like an enabled kill switch.
  native_pinger_enabled: ['true', 'false'],
  // Anything else would silently read as off.
  verification_mode: ['off', 'shadow', 'flag', 'block'],
  // Read as on only when exactly 'true'; a typo must be refused, not left looking like an enabled re-check.
  spot_check_enabled: ['true', 'false'],
  // Anything but 'weekly' reads as monthly, so a typo would silently change how often drivers are invoiced.
  commission_invoice_period: ['monthly', 'weekly'],
}

// Version rows (app_update_<app>_<platform>_min|recommended): the policy compares major.minor.patch,
// so '1.2', 'v1.2.3' or '1.2.3-beta' would silently compare as "no limit".
const VERSION_KEY_RE = /^app_update_(rider|driver)_(android|ios)_(min|recommended)$/
const VERSION_VALUE_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/

/**
 * min must never exceed recommended (a typo like 9.9.9 would hard-block every build). Returns the sibling key to
 * read plus a checker, or null when `key` is not a version row. Raise `recommended` before `min`.
 */
export function versionPairCheck(key: string): { siblingKey: string; check: (value: string, sibling: string) => string | null } | null {
  const m = /^(app_update_(?:rider|driver)_(?:android|ios))_(min|recommended)$/.exec(key)
  if (!m) return null
  const isMin = m[2] === 'min'
  const cmp = (a: string, b: string) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!
    return 0
  }
  return {
    siblingKey: `${m[1]}_${isMin ? 'recommended' : 'min'}`,
    check: (value, sibling) => {
      if (!VERSION_VALUE_RE.test(sibling)) return null
      if (isMin && cmp(value, sibling) > 0) return `minimum (${value}) can't be above recommended (${sibling}); raise recommended first`
      if (!isMin && cmp(value, sibling) < 0) return `recommended (${value}) can't be below minimum (${sibling}); lower minimum first`
      return null
    },
  }
}

const KYC_DAY_KEYS = ['kyc_reminder_day_1', 'kyc_reminder_day_2', 'kyc_reminder_day_3', 'kyc_pause_day'] as const

/** The onboarding reminder days must run first < second < third < pause day, or a reminder could never fire. `current` holds the four saved values. */
export function kycDayOrderError(key: string, value: string, current: Record<string, number>): string | null {
  if (!(KYC_DAY_KEYS as readonly string[]).includes(key)) return null
  const next = KYC_DAY_KEYS.map((k) => (k === key ? Number(value) : current[k]!))
  for (let i = 1; i < next.length; i++) {
    if (!(next[i - 1]! < next[i]!)) return 'reminder days must increase: first < second < third < pause day'
  }
  return null
}

export function getConfigBounds(key: string): ConfigBounds | null {
  return BOUNDS[key] ?? null
}

// City ids the spread engine is on for: empty (off everywhere) or a comma list of ids, no spaces.
const CITY_LIST_RE = /^(\d+(,\d+)*)?$/

// Driver ids (force/deny lists) and phone brands: a typo here would silently put the wrong drivers on or off the pinger.
const ID_LIST_RE = /^(\d+(,\d+)*)?$/
const BRAND_LIST_RE = /^([a-z0-9][a-z0-9 _-]*(,[a-z0-9][a-z0-9 _-]*)*)?$/

export function validateConfigBounds(key: string, value: string): string | null {
  const allowed = ALLOWED_VALUES[key]
  if (allowed && !allowed.includes(value)) return `value must be one of: ${allowed.join(', ')}`
  if (key === 'dispatch_spread_city_ids' && !CITY_LIST_RE.test(value)) return 'value must be empty or city ids separated by commas, e.g. 1,2'
  if ((key === 'native_pinger_force_driver_ids' || key === 'native_pinger_deny_driver_ids') && !ID_LIST_RE.test(value)) return 'value must be empty or driver ids separated by commas, e.g. 12,40'
  if (key === 'native_pinger_brands_off' && !BRAND_LIST_RE.test(value)) return 'value must be empty or lowercase brands separated by commas, e.g. xiaomi,vivo'
  if (key === 'native_pinger_min_version' && !VERSION_VALUE_RE.test(value)) return 'value must look like 1.2.3'
  if (VERSION_KEY_RE.test(key) && !VERSION_VALUE_RE.test(value)) return 'value must look like 1.2.3'

  if (key === 'kyc_banner_base_url' && value !== '' && !/^https:\/\/[^\s/]+\.[^\s/]+(\/[^\s]*)?[^\s/]$/.test(value)) return 'must be empty or a public https folder link with no trailing slash'

  const bounds = BOUNDS[key]
  if (!bounds) return null
  const n = Number(value)
  if (!Number.isFinite(n)) return 'value must be a number'
  if (n < bounds.min || n > bounds.max) return `value must be between ${bounds.min} and ${bounds.max}`
  return null
}
